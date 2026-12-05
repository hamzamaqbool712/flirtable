import { Router } from 'express';
import { z } from 'zod';
import { dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
const r = Router();
const fail = (res, code, message, status = 400) => res.status(status).json({ error: { code, message } });
async function current(req, res) {
    if (!dbConfigured) {
        fail(res, 'DATABASE_NOT_CONFIGURED', 'Database is not configured', 503);
        return null;
    }
    const user = await getSessionUser(req);
    if (!user)
        fail(res, 'UNAUTHENTICATED', 'Authentication required', 401);
    return user;
}
r.get('/blocked', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    res.json({ data: await dbQuery('SELECT b.blocked_user_id user_id,p.display_name FROM user_blocks b LEFT JOIN profiles p ON p.user_id=b.blocked_user_id WHERE b.user_id=? ORDER BY b.created_at DESC', [u.id]) });
}
catch (e) {
    next(e);
} });
r.post('/:id/block', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id === u.id)
        return fail(res, 'INVALID_TARGET', 'You cannot block this account', 422);
    await dbQuery('INSERT INTO user_blocks(user_id,blocked_user_id) VALUES(?,?)', [u.id, id]);
    res.status(201).json({ data: { blocked: true } });
}
catch (e) {
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'ALREADY_BLOCKED', 'Account is already blocked', 409);
    next(e);
} });
r.delete('/:id/block', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('DELETE FROM user_blocks WHERE user_id=? AND blocked_user_id=?', [u.id, req.params.id]);
    res.json({ data: { blocked: false } });
}
catch (e) {
    next(e);
} });
r.post('/', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ reportedUserId: z.number().int().positive(), contentType: z.enum(['profile', 'message', 'photo', 'story', 'call', 'live_stream']), contentId: z.number().int().positive().nullable().optional(), category: z.string().trim().min(2).max(80), description: z.string().trim().min(2).max(2000), evidenceIds: z.array(z.number().int().positive()).max(10).default([]) }).parse(req.body || {});
    if (b.reportedUserId === u.id)
        return fail(res, 'INVALID_TARGET', 'You cannot report your own account', 422);
    const result = await dbTransaction(async (c) => { const [recent] = await c.execute('SELECT id FROM reports WHERE reporter_id=? AND reported_user_id=? AND created_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 10 MINUTE) LIMIT 1', [u.id, b.reportedUserId]); if (recent[0])
        throw Object.assign(new Error('Duplicate report'), { code: 'DUPLICATE_REPORT' }); const [raw] = await c.execute('INSERT INTO reports(reporter_id,reported_user_id,content_type,content_id,category,reason,description) VALUES(?,?,?,?,?,?,?)', [u.id, b.reportedUserId, b.contentType, b.contentId || null, b.category, b.category, b.description]); for (const evidenceId of b.evidenceIds)
        await c.execute('INSERT INTO report_evidence(report_id,media_id,content_type) SELECT ?,id,scope FROM media_assets WHERE id=? AND user_id=?', [raw.insertId, evidenceId, u.id]); return raw.insertId; });
    res.status(201).json({ data: { id: result } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid report data');
    if (e.code === 'DUPLICATE_REPORT')
        return fail(res, 'DUPLICATE_REPORT', 'A similar report was recently submitted', 409);
    next(e);
} });
export default r;
