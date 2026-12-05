import { Router } from 'express';
import { z } from 'zod';
import { dbConfigured } from '../config/env.js';
import { dbQuery } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
const r = Router();
const fail = (res, c, m, s = 400) => res.status(s).json({ error: { code: c, message: m } });
async function current(req, res) { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL for notifications', 503);
    return null;
} const u = await getSessionUser(req); if (!u)
    fail(res, 'UNAUTHENTICATED', 'Authentication required', 401); return u; }
r.get('/notifications', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    res.json({ data: await dbQuery('SELECT n.id,n.type,n.payload,n.created_at,r.read_at FROM notifications n LEFT JOIN notification_reads r ON r.notification_id=n.id AND r.user_id=? WHERE n.user_id=? ORDER BY n.created_at DESC LIMIT 100', [u.id, u.id]) });
}
catch (e) {
    next(e);
} });
r.post('/notifications/:id/read', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('INSERT INTO notification_reads(notification_id,user_id) VALUES(?,?) ON DUPLICATE KEY UPDATE read_at=UTC_TIMESTAMP()', [req.params.id, u.id]);
    res.json({ data: { read: true } });
}
catch (e) {
    next(e);
} });
r.post('/notifications/read-all', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('INSERT IGNORE INTO notification_reads(notification_id,user_id) SELECT id,? FROM notifications WHERE user_id=?', [u.id, u.id]);
    res.json({ data: { read: true } });
}
catch (e) {
    next(e);
} });
r.post('/notifications/preferences', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ notifyMessages: z.boolean().optional(), notifyCalls: z.boolean().optional(), notifyEmail: z.boolean().optional(), marketingConsent: z.boolean().optional() }).parse(req.body || {});
    await dbQuery('UPDATE user_preferences SET notify_messages=COALESCE(?,notify_messages),notify_calls=COALESCE(?,notify_calls),notify_email=COALESCE(?,notify_email),marketing_consent=COALESCE(?,marketing_consent) WHERE user_id=?', [b.notifyMessages ?? null, b.notifyCalls ?? null, b.notifyEmail ?? null, b.marketingConsent ?? null, u.id]);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid notification preferences');
    next(e);
} });
export default r;
