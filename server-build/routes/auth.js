import { Router } from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import { z } from 'zod';
import rateLimit from 'express-rate-limit';
import { dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { getSessionUser, issueSession, revokeAll, revokeSession, localAdminEnabled, issueLocalAdminSession } from '../auth/session.js';
import { smtpConfigured, sendAuthEmail } from '../integrations/smtp.js';
import { startOAuth, finishOAuth } from '../auth/oauth.js';
const fail = (res, code, message, status = 400) => res.status(status).json({ error: { code, message } });
const auth = Router();
const loginLimit = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, standardHeaders: true, legacyHeaders: false, message: { error: { code: 'RATE_LIMITED', message: 'Too many login attempts' } } });
const register = z.object({ email: z.string().trim().email().max(320), password: z.string().min(12).max(200), displayName: z.string().trim().min(2).max(80), dateOfBirth: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), gender: z.string().max(40).optional(), isAdultVerified: z.literal(true), termsAccepted: z.literal(true), privacyAccepted: z.literal(true) });
const credentials = z.object({ email: z.string().trim().email(), password: z.string().min(1).max(200) });
export const ageOk = (dob) => { const d = new Date(`${dob}T00:00:00Z`), now = new Date(); let age = now.getUTCFullYear() - d.getUTCFullYear(); if (now.getUTCMonth() < d.getUTCMonth() || (now.getUTCMonth() === d.getUTCMonth() && now.getUTCDate() < d.getUTCDate()))
    age--; return d.getTime() <= now.getTime() && age >= 18; };
auth.post('/register', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const b = register.parse(req.body || {});
    if (!ageOk(b.dateOfBirth))
        return fail(res, 'AGE_INELIGIBLE', 'You must be at least 18 years old');
    const hash = await bcrypt.hash(b.password, 12);
    const verificationToken = crypto.randomBytes(32).toString('hex');
    const userId = await dbTransaction(async (c) => { const [r] = await c.execute("INSERT INTO users(email,password_hash,role,account_type,is_adult_verified) VALUES(?,?, 'user','email',TRUE)", [b.email.toLowerCase(), hash]); await c.execute('INSERT INTO profiles(user_id,display_name,date_of_birth,gender) VALUES(?,?,?,?)', [r.insertId, b.displayName, b.dateOfBirth, b.gender || null]); await c.execute('INSERT INTO wallets(user_id) VALUES(?)', [r.insertId]); await c.execute('INSERT INTO email_verifications(user_id,token_hash,expires_at) VALUES(?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR))', [r.insertId, crypto.createHash('sha256').update(verificationToken).digest('hex')]); return r.insertId; });
    let emailDelivery = 'not_configured';
    if (smtpConfigured) {
        try {
            await sendAuthEmail(b.email.toLowerCase(), 'Verify your Flirra email', `<p>Welcome to Flirra.</p><p>Verify your email using the secure link in your account.</p>`);
            emailDelivery = 'accepted';
        }
        catch {
            emailDelivery = 'failed';
        }
    }
    await issueSession(userId, req, res);
    res.status(201).json({ data: { id: userId, email: b.email.toLowerCase(), displayName: b.displayName, emailVerification: emailDelivery } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', e.issues[0]?.message || 'Invalid registration');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'EMAIL_EXISTS', 'Email already registered', 409);
    next(e);
} });
auth.post('/login', loginLimit, async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const b = credentials.parse(req.body || {}), rows = await dbQuery('SELECT id,email,password_hash,role,account_type,status FROM users WHERE email=? LIMIT 1', [b.email.toLowerCase()]), u = rows[0];
    if (!u || u.status !== 'active' || !u.password_hash || !(await bcrypt.compare(b.password, u.password_hash)))
        return fail(res, 'INVALID_CREDENTIALS', 'Invalid email or password', 401);
    await dbQuery('UPDATE users SET last_login_at=UTC_TIMESTAMP() WHERE id=?', [u.id]);
    const csrf = await issueSession(u.id, req, res);
    res.json({ data: { id: u.id, email: u.email, role: u.role, accountType: u.account_type, csrfToken: csrf } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid email or password');
    next(e);
} });
auth.post('/guest', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const id = await dbTransaction(async (c) => { const [r] = await c.execute("INSERT INTO users(email,role,account_type,is_adult_verified) VALUES(NULL,'user','guest',TRUE)"); await c.execute('INSERT INTO profiles(user_id,display_name) VALUES(?,?)', [r.insertId, 'Guest']); await c.execute('INSERT INTO wallets(user_id) VALUES(?)', [r.insertId]); return r.insertId; });
    await issueSession(id, req, res);
    res.status(201).json({ data: { id, accountType: 'guest' } });
}
catch (e) {
    next(e);
} });
auth.post('/logout', async (req, res, next) => { try {
    await revokeSession(req, res);
    res.status(204).end();
}
catch (e) {
    next(e);
} });
auth.get('/me', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    res.json({ data: { id: u.id, email: u.email, role: u.role, accountType: u.accountType, status: u.status, displayName: u.displayName, csrfToken: u.csrfToken } });
}
catch (e) {
    next(e);
} });
auth.post('/logout-all', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    await revokeAll(u.id);
    await revokeSession(req, res);
    res.status(204).end();
}
catch (e) {
    next(e);
} });
auth.get('/sessions', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    const rows = await dbQuery('SELECT id,created_at,last_seen_at,expires_at,user_agent,ip_address FROM sessions WHERE user_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP() ORDER BY created_at DESC', [u.id]);
    res.json({ data: rows });
}
catch (e) {
    next(e);
} });
auth.delete('/sessions/:id', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    await dbQuery('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE id=? AND user_id=?', [req.params.id, u.id]);
    res.status(204).end();
}
catch (e) {
    next(e);
} });
auth.post('/change-password', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    const b = z.object({ currentPassword: z.string(), newPassword: z.string().min(12).max(200) }).parse(req.body || {});
    const rows = await dbQuery('SELECT password_hash FROM users WHERE id=?', [u.id]);
    if (!rows[0]?.password_hash || !(await bcrypt.compare(b.currentPassword, rows[0].password_hash)))
        return fail(res, 'INVALID_CREDENTIALS', 'Current password is incorrect', 401);
    await dbQuery('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(b.newPassword, 12), u.id]);
    await revokeAll(u.id);
    res.clearCookie('flirra_session', { path: '/' });
    res.clearCookie('flirra_csrf', { path: '/' });
    res.status(204).end();
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Password must be at least 12 characters');
    next(e);
} });
auth.post('/forgot-password', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const email = z.string().email().parse(req.body?.email).toLowerCase(), rows = await dbQuery('SELECT id FROM users WHERE email=? AND status<>\'deleted\' LIMIT 1', [email]);
    let delivery = 'not_configured';
    if (rows[0]) {
        const raw = crypto.randomBytes(32).toString('hex');
        await dbQuery('INSERT INTO password_resets(user_id,token_hash,expires_at) VALUES(?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 MINUTE))', [rows[0].id, crypto.createHash('sha256').update(raw).digest('hex')]);
        if (smtpConfigured) {
            try {
                await sendAuthEmail(email, 'Reset your Flirra password', `<p>A password reset was requested for your account.</p>`);
                delivery = 'accepted';
            }
            catch {
                delivery = 'failed';
            }
        }
    }
    res.json({ data: { message: 'If the account exists, reset instructions will be sent when email delivery is configured.', delivery } });
}
catch (e) {
    next(e);
} });
auth.post('/verify-email', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const b = z.object({ token: z.string().min(20) }).parse(req.body || {}), hash = crypto.createHash('sha256').update(b.token).digest('hex');
    const rows = await dbQuery('SELECT user_id FROM email_verifications WHERE token_hash=? AND expires_at>UTC_TIMESTAMP() AND used_at IS NULL LIMIT 1', [hash]);
    if (!rows[0])
        return fail(res, 'TOKEN_INVALID', 'Verification token is invalid or expired', 400);
    await dbTransaction(async (c) => { await c.execute('UPDATE users SET email_verified_at=UTC_TIMESTAMP() WHERE id=?', [rows[0].user_id]); await c.execute('UPDATE email_verifications SET used_at=UTC_TIMESTAMP() WHERE token_hash=?', [hash]); });
    res.json({ data: { verified: true } });
}
catch (e) {
    next(e);
} });
auth.post('/reset-password', async (req, res, next) => { try {
    const b = z.object({ token: z.string().min(20), password: z.string().min(12).max(200) }).parse(req.body || {}), hash = crypto.createHash('sha256').update(b.token).digest('hex'), rows = await dbQuery('SELECT user_id FROM password_resets WHERE token_hash=? AND expires_at>UTC_TIMESTAMP() AND used_at IS NULL LIMIT 1', [hash]);
    if (!rows[0])
        return fail(res, 'TOKEN_INVALID', 'Reset token is invalid or expired');
    await dbTransaction(async (c) => { await c.execute('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(b.password, 12), rows[0].user_id]); await c.execute('UPDATE password_resets SET used_at=UTC_TIMESTAMP() WHERE token_hash=?', [hash]); await c.execute('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=?', [rows[0].user_id]); });
    res.status(204).end();
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid password reset request');
    next(e);
} });
auth.post('/guest/convert', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    if (u.accountType !== 'guest')
        return fail(res, 'ALREADY_REGISTERED', 'Account is already registered', 409);
    const b = z.object({ email: z.string().email(), password: z.string().min(12).max(200), displayName: z.string().min(2).max(80) }).parse(req.body || {});
    await dbTransaction(async (c) => { await c.execute("UPDATE users SET email=?,password_hash=?,account_type='email' WHERE id=? AND account_type='guest'", [b.email.toLowerCase(), await bcrypt.hash(b.password, 12), u.id]); await c.execute('UPDATE profiles SET display_name=? WHERE user_id=?', [b.displayName, u.id]); });
    await revokeAll(u.id);
    const csrf = await issueSession(u.id, req, res);
    res.json({ data: { id: u.id, email: b.email.toLowerCase(), displayName: b.displayName, csrfToken: csrf } });
}
catch (e) {
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'EMAIL_EXISTS', 'Email already registered', 409);
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid account conversion');
    next(e);
} });
auth.patch('/profile', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    const b = z.object({ displayName: z.string().min(2).max(80).optional(), gender: z.string().max(40).optional(), bio: z.string().max(2000).optional() }).parse(req.body || {});
    await dbQuery('UPDATE profiles SET display_name=COALESCE(?,display_name),gender=COALESCE(?,gender),bio=COALESCE(?,bio) WHERE user_id=?', [b.displayName || null, b.gender || null, b.bio || null, u.id]);
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} });
auth.post('/creator/apply', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    const b = z.object({ identityReference: z.string().min(3).max(255), submit: z.boolean().default(false) }).parse(req.body || {});
    await dbQuery("INSERT INTO creator_applications(user_id,identity_reference,verification_status,submitted_at) VALUES(?,?,?,IF(?,UTC_TIMESTAMP(),NULL)) ON DUPLICATE KEY UPDATE identity_reference=VALUES(identity_reference),verification_status=IF(?, 'pending_verification', verification_status),submitted_at=IF(?,UTC_TIMESTAMP(),submitted_at)", [u.id, b.identityReference, b.submit ? 'pending_verification' : 'draft', b.submit, b.submit, b.submit]);
    res.status(201).json({ data: { status: b.submit ? 'pending_verification' : 'draft' } });
}
catch (e) {
    next(e);
} });
auth.get('/google', async (req, res, next) => { try {
    if (!await startOAuth('google', req, res))
        return fail(res, 'OAUTH_NOT_CONFIGURED', 'Google authentication is not configured', 503);
}
catch (e) {
    next(e);
} });
auth.get('/google/callback', async (req, res) => { try {
    const user = await finishOAuth('google', req, res, String(req.query.code || ''), String(req.query.state || ''));
    res.json({ data: { id: user.id, email: user.email, role: user.role } });
}
catch (e) {
    res.status(e.message === 'OAUTH_NOT_CONFIGURED' ? 503 : 400).json({ error: { code: e.message, message: 'Google authentication could not be completed' } });
} });
auth.get('/apple', async (req, res, next) => { try {
    if (!await startOAuth('apple', req, res))
        return fail(res, 'OAUTH_NOT_CONFIGURED', 'Apple authentication is not configured', 503);
}
catch (e) {
    next(e);
} });
auth.post('/apple/callback', async (req, res) => { try {
    const user = await finishOAuth('apple', req, res, String(req.body?.code || ''), String(req.body?.state || ''));
    res.json({ data: { id: user.id, email: user.email, role: user.role } });
}
catch (e) {
    res.status(e.message === 'OAUTH_NOT_CONFIGURED' ? 503 : 400).json({ error: { code: e.message, message: 'Apple authentication could not be completed' } });
} });
auth.delete('/account', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    const b = z.object({ password: z.string().min(1) }).parse(req.body || {});
    const rows = await dbQuery('SELECT password_hash FROM users WHERE id=?', [u.id]);
    if (!rows[0]?.password_hash || !(await bcrypt.compare(b.password, rows[0].password_hash)))
        return fail(res, 'REAUTHENTICATION_REQUIRED', 'Password confirmation required', 401);
    await dbTransaction(async (c) => { await c.execute("UPDATE users SET status='deleted',email=NULL,password_hash=NULL WHERE id=?", [u.id]); await c.execute('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=?', [u.id]); await c.execute("INSERT INTO account_deletion_requests(user_id,status,confirmed_at,completed_at) VALUES(?, 'completed',UTC_TIMESTAMP(),UTC_TIMESTAMP())", [u.id]); });
    res.clearCookie('flirra_session', { path: '/' });
    res.clearCookie('flirra_csrf', { path: '/' });
    res.status(204).end();
}
catch (e) {
    next(e);
} });
export const adminAuth = Router();
adminAuth.post('/login', loginLimit, async (req, res, next) => { try {
    if (!localAdminEnabled())
        return next();
    const b = credentials.parse(req.body || {}), email = (process.env.LOCAL_ADMIN_EMAIL || 'admin@gmail.com').toLowerCase(), password = process.env.LOCAL_ADMIN_PASSWORD || 'Admin123456789';
    if (b.email.toLowerCase() !== email || b.password !== password)
        return fail(res, 'INVALID_CREDENTIALS', 'Invalid local administrator credentials', 401);
    const csrfToken = issueLocalAdminSession(res);
    res.json({ data: { id: 0, email, role: 'super_admin', csrfToken } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid administrator credentials');
    next(e);
} });
adminAuth.get('/me', async (req, res, next) => { try {
    if (!localAdminEnabled())
        return next();
    const u = await getSessionUser(req);
    if (!u)
        return fail(res, 'FORBIDDEN', 'Administrator access required', 403);
    res.json({ data: { id: 0, email: u.email, role: 'super_admin', displayName: u.displayName, avatarUrl: null, csrfToken: u.csrfToken } });
}
catch (e) {
    next(e);
} });
adminAuth.post('/login', loginLimit, async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const b = credentials.parse(req.body || {}), rows = await dbQuery("SELECT id,email,password_hash,role,status FROM users WHERE email=? AND role IN ('admin','super_admin') LIMIT 1", [b.email.toLowerCase()]), u = rows[0];
    if (!u || u.status !== 'active' || !u.password_hash || !(await bcrypt.compare(b.password, u.password_hash)))
        return fail(res, 'INVALID_CREDENTIALS', 'Invalid administrator credentials', 401);
    const csrf = await issueSession(u.id, req, res);
    res.json({ data: { id: u.id, email: u.email, role: u.role, csrfToken: csrf } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid administrator credentials');
    next(e);
} });
adminAuth.get('/me', async (req, res, next) => { try {
    const u = await getSessionUser(req);
    if (!u || !['admin', 'super_admin'].includes(u.role))
        return fail(res, 'FORBIDDEN', 'Administrator access required', 403);
    const rows = await dbQuery('SELECT ph.url avatarUrl FROM user_photos ph WHERE ph.user_id=? ORDER BY ph.sort_order,ph.id LIMIT 1', [u.id]);
    res.json({ data: { id: u.id, email: u.email, role: u.role, displayName: u.displayName, avatarUrl: rows[0]?.avatarUrl || null, csrfToken: u.csrfToken } });
}
catch (e) {
    next(e);
} });
adminAuth.post('/logout', async (req, res, next) => { try {
    await revokeSession(req, res);
    res.status(204).end();
}
catch (e) {
    next(e);
} });
adminAuth.post('/confirm-email', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
    const b = z.object({ token: z.string().min(20) }).parse(req.body || {}), hash = crypto.createHash('sha256').update(b.token).digest('hex');
    const rows = await dbQuery('SELECT id,user_id,new_email FROM email_change_requests WHERE token_hash=? AND expires_at>UTC_TIMESTAMP() AND used_at IS NULL LIMIT 1', [hash]);
    if (!rows[0])
        return fail(res, 'TOKEN_INVALID', 'Email change token is invalid or expired', 400);
    const existing = await dbQuery('SELECT id FROM users WHERE email=? AND status<>\'deleted\' LIMIT 1', [rows[0].new_email]);
    if (existing[0] && Number(existing[0].id) !== Number(rows[0].user_id))
        return fail(res, 'EMAIL_EXISTS', 'That email is already in use', 409);
    await dbTransaction(async (c) => { await c.execute('UPDATE users SET email=? WHERE id=?', [rows[0].new_email, rows[0].user_id]); await c.execute('UPDATE email_change_requests SET used_at=UTC_TIMESTAMP() WHERE id=?', [rows[0].id]); });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid email change token');
    next(e);
} });
export default auth;
