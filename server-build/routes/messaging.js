import { Router } from 'express';
import { z } from 'zod';
import { dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
const r = Router();
const fail = (res, c, m, s = 400) => res.status(s).json({ error: { code: c, message: m } });
async function current(req, res) { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL to load messages', 503);
    return null;
} const u = await getSessionUser(req); if (!u)
    fail(res, 'UNAUTHENTICATED', 'Authentication required', 401); return u; }
async function member(id, userId) { const x = await dbQuery('SELECT 1 FROM conversation_members WHERE conversation_id=? AND user_id=?', [id, userId]); return !!x[0]; }
r.get('/conversations', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const q = String(req.query.q || '').trim();
    res.json({ data: await dbQuery('SELECT c.id,c.created_at,MAX(m.created_at) last_activity,COUNT(CASE WHEN m.read_at IS NULL AND m.sender_id<>? THEN 1 END) unread,MAX(CASE WHEN cm.user_id<>? THEN cm.user_id END) other_user_id,MAX(CASE WHEN cm.user_id<>? THEN p.display_name END) other_name,MAX(CASE WHEN cm.user_id<>? THEN pr.status END) online_status FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id LEFT JOIN profiles p ON p.user_id=cm.user_id LEFT JOIN presence pr ON pr.user_id=cm.user_id LEFT JOIN messages m ON m.conversation_id=c.id WHERE c.id IN (SELECT conversation_id FROM conversation_members WHERE user_id=?) AND (?=\'\' OR p.display_name LIKE ?) GROUP BY c.id ORDER BY last_activity DESC', [u.id, u.id, u.id, u.id, u.id, q, `%${q}%`]) });
}
catch (e) {
    next(e);
} });
r.post('/conversations', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ userId: z.number().int().positive() }).parse(req.body || {});
    if (b.userId === u.id)
        return fail(res, 'INVALID_TARGET', 'Cannot message yourself', 422);
    const blocked = await dbQuery('SELECT 1 FROM user_blocks WHERE (user_id=? AND blocked_user_id=?) OR (user_id=? AND blocked_user_id=?)', [u.id, b.userId, b.userId, u.id]);
    if (blocked.length)
        return fail(res, 'BLOCKED', 'Messaging is unavailable', 403);
    const existing = await dbQuery('SELECT c.id FROM conversations c JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=? JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=? WHERE (SELECT COUNT(*) FROM conversation_members x WHERE x.conversation_id=c.id)=2 LIMIT 1', [u.id, b.userId]);
    if (existing[0])
        return res.json({ data: { id: existing[0].id } });
    const id = await dbTransaction(async (c) => { const [x] = await c.execute('INSERT INTO conversations VALUES (NULL,DEFAULT)'); await c.execute('INSERT INTO conversation_members VALUES (?,?),(?,?)', [x.insertId, u.id, x.insertId, b.userId]); return x.insertId; });
    res.status(201).json({ data: { id } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid conversation');
    next(e);
} });
r.get('/conversations/:id/messages', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const id = Number(req.params.id);
    if (!await member(id, u.id))
        return fail(res, 'FORBIDDEN', 'Conversation access denied', 403);
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER;
    const data = await dbQuery('SELECT m.id,m.sender_id,m.body,m.created_at,m.read_at,m.deleted_at,ma.id attachment_id,ma.media_id FROM messages m LEFT JOIN message_attachments ma ON ma.message_id=m.id WHERE m.conversation_id=? AND m.id<? ORDER BY m.id DESC LIMIT 50', [id, before]);
    res.json({ data: data.reverse() });
}
catch (e) {
    next(e);
} });
r.post('/conversations/:id/messages', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const id = Number(req.params.id);
    if (!await member(id, u.id))
        return fail(res, 'FORBIDDEN', 'Conversation access denied', 403);
    const b = z.object({ body: z.string().trim().min(1).max(4000), attachmentId: z.number().int().positive().optional() }).parse(req.body || {});
    const recent = await dbQuery('SELECT id FROM messages WHERE conversation_id=? AND sender_id=? AND body=? AND created_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 5 SECOND) LIMIT 1', [id, u.id, b.body]);
    if (recent[0])
        return fail(res, 'DUPLICATE_MESSAGE', 'Duplicate message', 409);
    const mid = await dbTransaction(async (c) => { const [x] = await c.execute('INSERT INTO messages(conversation_id,sender_id,body) VALUES(?,?,?)', [id, u.id, b.body]); if (b.attachmentId)
        await c.execute('INSERT INTO message_attachments(message_id,media_id) SELECT ?,id FROM media_assets WHERE id=? AND user_id=?', [x.insertId, b.attachmentId, u.id]); return x.insertId; });
    res.status(201).json({ data: { id: mid } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid message');
    next(e);
} });
r.post('/conversations/:id/read', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const id = Number(req.params.id);
    if (!await member(id, u.id))
        return fail(res, 'FORBIDDEN', 'Conversation access denied', 403);
    await dbQuery('UPDATE messages SET read_at=UTC_TIMESTAMP() WHERE conversation_id=? AND sender_id<>? AND read_at IS NULL', [id, u.id]);
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} });
r.delete('/messages/:id', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('UPDATE messages SET deleted_at=UTC_TIMESTAMP(),body=\'[deleted]\' WHERE id=? AND sender_id=?', [req.params.id, u.id]);
    res.json({ data: { deleted: true } });
}
catch (e) {
    next(e);
} });
r.post('/conversations/:id/typing', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const id = Number(req.params.id);
    if (!await member(id, u.id))
        return fail(res, 'FORBIDDEN', 'Conversation access denied', 403);
    const active = req.body?.active !== false;
    if (active)
        await dbQuery('INSERT INTO typing_indicators(conversation_id,user_id,expires_at) VALUES(?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 8 SECOND)) ON DUPLICATE KEY UPDATE expires_at=DATE_ADD(UTC_TIMESTAMP(),INTERVAL 8 SECOND)', [id, u.id]);
    else
        await dbQuery('DELETE FROM typing_indicators WHERE conversation_id=? AND user_id=?', [id, u.id]);
    res.json({ data: { active } });
}
catch (e) {
    next(e);
} });
r.get('/conversations/:id/typing', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const id = Number(req.params.id);
    if (!await member(id, u.id))
        return fail(res, 'FORBIDDEN', 'Conversation access denied', 403);
    res.json({ data: await dbQuery('SELECT t.user_id,p.display_name FROM typing_indicators t JOIN profiles p ON p.user_id=t.user_id WHERE t.conversation_id=? AND t.user_id<>? AND t.expires_at>UTC_TIMESTAMP()', [id, u.id]) });
}
catch (e) {
    next(e);
} });
export default r;
