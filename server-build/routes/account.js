import { Router } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { z } from 'zod';
import { dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
import { smtpConfigured, sendAuthEmail } from '../integrations/smtp.js';
const r = Router();
const fail = (res, code, message, status = 400) => res.status(status).json({ error: { code, message } });
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'].includes(file.mimetype)) });
async function user(req, res) { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    return null;
} const u = await getSessionUser(req); if (!u)
    fail(res, 'UNAUTHENTICATED', 'Authentication required', 401); return u; }
r.get('/profile', async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    const rows = await dbQuery('SELECT u.id,u.email,u.email_verified_at,p.display_name,p.date_of_birth,p.gender,p.bio FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id=?', [u.id]);
    res.json({ data: rows[0] || null });
}
catch (e) {
    next(e);
} });
r.get('/preferences', async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    await dbQuery('INSERT IGNORE INTO user_preferences(user_id) VALUES(?)', [u.id]);
    const rows = await dbQuery('SELECT profile_visibility,online_status_visible,message_permission,call_permission,notify_messages,notify_calls,notify_security,notify_email,marketing_consent FROM user_preferences WHERE user_id=?', [u.id]);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} });
r.patch('/preferences', async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    const b = z.object({ profileVisibility: z.enum(['everyone', 'members', 'private']).optional(), onlineStatusVisible: z.boolean().optional(), messagePermission: z.enum(['everyone', 'matches', 'none']).optional(), callPermission: z.enum(['everyone', 'matches', 'none']).optional(), notifyMessages: z.boolean().optional(), notifyCalls: z.boolean().optional(), notifyEmail: z.boolean().optional(), marketingConsent: z.boolean().optional() }).parse(req.body || {});
    await dbQuery('INSERT INTO user_preferences(user_id,profile_visibility,online_status_visible,message_permission,call_permission,notify_messages,notify_calls,notify_email,marketing_consent) VALUES(?,?,?,?,?,?,?,?,?) ON DUPLICATE KEY UPDATE profile_visibility=COALESCE(VALUES(profile_visibility),profile_visibility),online_status_visible=COALESCE(VALUES(online_status_visible),online_status_visible),message_permission=COALESCE(VALUES(message_permission),message_permission),call_permission=COALESCE(VALUES(call_permission),call_permission),notify_messages=COALESCE(VALUES(notify_messages),notify_messages),notify_calls=COALESCE(VALUES(notify_calls),notify_calls),notify_email=COALESCE(VALUES(notify_email),notify_email),marketing_consent=COALESCE(VALUES(marketing_consent),marketing_consent)', [u.id, b.profileVisibility || null, b.onlineStatusVisible ?? null, b.messagePermission || null, b.callPermission || null, b.notifyMessages ?? null, b.notifyCalls ?? null, b.notifyEmail ?? null, b.marketingConsent ?? null]);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid preference value');
    next(e);
} });
r.patch('/profile', async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    const b = z.object({ displayName: z.string().min(2).max(80).optional(), gender: z.string().max(40).optional(), bio: z.string().max(2000).optional() }).parse(req.body || {});
    await dbQuery('UPDATE profiles SET display_name=COALESCE(?,display_name),gender=COALESCE(?,gender),bio=COALESCE(?,bio) WHERE user_id=?', [b.displayName || null, b.gender || null, b.bio || null, u.id]);
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} });
r.post('/email-change', async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    const b = z.object({ newEmail: z.string().email(), password: z.string().min(1) }).parse(req.body || {});
    const rows = await dbQuery('SELECT password_hash FROM users WHERE id=?', [u.id]);
    const bcrypt = (await import('bcryptjs')).default;
    if (!rows[0]?.password_hash || !(await bcrypt.compare(b.password, rows[0].password_hash)))
        return fail(res, 'REAUTHENTICATION_REQUIRED', 'Password confirmation required', 401);
    const exists = await dbQuery('SELECT id FROM users WHERE email=? AND id<>? LIMIT 1', [b.newEmail.toLowerCase(), u.id]);
    if (exists[0])
        return fail(res, 'EMAIL_EXISTS', 'Email already registered', 409);
    const raw = crypto.randomBytes(32).toString('hex');
    await dbQuery('INSERT INTO email_change_requests(user_id,new_email,token_hash,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 MINUTE))', [u.id, b.newEmail.toLowerCase(), crypto.createHash('sha256').update(raw).digest('hex')]);
    if (!smtpConfigured)
        return fail(res, 'SMTP_NOT_CONFIGURED', 'Email delivery is not configured', 503);
    try {
        await sendAuthEmail(b.newEmail.toLowerCase(), 'Verify your new Flirra email', '<p>Use the verification link from your Flirra account to confirm this address.</p>');
    }
    catch {
        return fail(res, 'EMAIL_DELIVERY_FAILED', 'The verification email could not be accepted', 502);
    }
    res.json({ data: { status: 'verification_required' } });
}
catch (e) {
    next(e);
} });
r.post('/email-change/verify', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const b = z.object({ token: z.string().min(20) }).parse(req.body || {}), h = crypto.createHash('sha256').update(b.token).digest('hex');
    const rows = await dbQuery('SELECT id,user_id,new_email FROM email_change_requests WHERE token_hash=? AND expires_at>UTC_TIMESTAMP() AND used_at IS NULL LIMIT 1', [h]);
    if (!rows[0])
        return fail(res, 'TOKEN_INVALID', 'Email-change token is invalid or expired');
    await dbTransaction(async (c) => { await c.execute('UPDATE users SET email=?,email_verified_at=UTC_TIMESTAMP() WHERE id=?', [rows[0].new_email, rows[0].user_id]); await c.execute('UPDATE email_change_requests SET used_at=UTC_TIMESTAMP() WHERE id=?', [rows[0].id]); await c.execute('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=?', [rows[0].user_id]); });
    res.json({ data: { verified: true } });
}
catch (e) {
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'EMAIL_EXISTS', 'Email already registered', 409);
    next(e);
} });
r.post('/creator/application', async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    const rows = await dbQuery('SELECT id,verification_status,identity_reference,review_notes,submitted_at FROM creator_applications WHERE user_id=?', [u.id]);
    res.json({ data: rows[0] || { verification_status: 'draft' } });
}
catch (e) {
    next(e);
} });
r.post('/media', upload.single('file'), async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    if (!req.file)
        return fail(res, 'FILE_INVALID', 'A supported file is required');
    const scope = req.body.scope === 'creator_document' ? 'creator_document' : 'profile';
    if (scope === 'creator_document' && !['creator', 'admin', 'super_admin'].includes(u.role))
        return fail(res, 'FORBIDDEN', 'Creator document upload is restricted', 403);
    const b = req.file.buffer;
    const signature = (req.file.mimetype === 'image/jpeg' && b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) || (req.file.mimetype === 'image/png' && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) || (req.file.mimetype === 'image/webp' && b.subarray(8, 12).toString() === 'WEBP') || (req.file.mimetype === 'application/pdf' && b.subarray(0, 5).toString() === '%PDF-');
    if (!signature)
        return fail(res, 'FILE_INVALID', 'File signature does not match its type');
    const key = `${u.id}/${crypto.randomUUID()}${req.file.mimetype === 'application/pdf' ? '.pdf' : '.bin'}`, base = process.env.MEDIA_ROOT || path.join(process.cwd(), 'storage'), dir = path.join(base, scope === 'profile' ? 'public' : 'private');
    await fs.mkdir(path.join(dir, String(u.id)), { recursive: true });
    await fs.writeFile(path.join(dir, key), b, { flag: 'wx' });
    const id = await dbTransaction(async (c) => { const [raw] = await c.execute('INSERT INTO media_assets(user_id,scope,storage_key,mime_type,size_bytes) VALUES(?,?,?,?,?)', [u.id, scope, key, req.file.mimetype, b.length]); if (scope === 'profile')
        await c.execute('INSERT INTO user_photos(user_id,url,sort_order) VALUES(?,?,0)', [u.id, `/media/public/${key}`]); return raw.insertId; });
    res.status(201).json({ data: { id, scope } });
}
catch (e) {
    next(e);
} });
r.delete('/media/:id', async (req, res, next) => { try {
    const u = await user(req, res);
    if (!u)
        return;
    const rows = await dbQuery('SELECT id,storage_key FROM media_assets WHERE id=? AND user_id=? LIMIT 1', [req.params.id, u.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Media not found', 404);
    await dbTransaction(async (c) => { await c.execute('DELETE FROM media_assets WHERE id=? AND user_id=?', [rows[0].id, u.id]); await c.execute('DELETE FROM user_photos WHERE user_id=? AND url LIKE ?', [u.id, `%${rows[0].storage_key}`]); });
    const base = process.env.MEDIA_ROOT || path.join(process.cwd(), 'storage');
    await fs.rm(path.join(base, rows[0].scope === 'creator_document' ? 'private' : 'public', rows[0].storage_key), { force: true });
    res.status(204).end();
}
catch (e) {
    next(e);
} });
export default r;
