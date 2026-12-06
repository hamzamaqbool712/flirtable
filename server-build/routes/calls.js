import { Router } from 'express';
import { z } from 'zod';
import { AccessToken } from 'livekit-server-sdk';
import { dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
import { resolveIntegration } from '../integrations/config.js';
const r = Router();
const fail = (res, c, m, s = 400) => res.status(s).json({ error: { code: c, message: m } });
async function current(req, res) { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL for video calls', 503);
    return null;
} const u = await getSessionUser(req); if (!u)
    fail(res, 'UNAUTHENTICATED', 'Authentication required', 401); return u; }
async function allowed(a, b) { const x = await dbQuery('SELECT 1 FROM users a JOIN users b ON b.id=? LEFT JOIN user_blocks x ON x.user_id=a.id AND x.blocked_user_id=b.id LEFT JOIN moderation_restrictions r ON r.user_id=a.id AND r.restriction_type=\'calls\' AND r.revoked_at IS NULL AND (r.expires_at IS NULL OR r.expires_at>UTC_TIMESTAMP()) WHERE a.id=? AND a.status=\'active\' AND b.status=\'active\' AND a.is_adult_verified=TRUE AND b.is_adult_verified=TRUE AND x.user_id IS NULL AND r.id IS NULL', [b, a]); return !!x[0]; }
r.post('/', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ recipientId: z.number().int().positive(), callType: z.enum(['video', 'audio']).default('video') }).parse(req.body || {});
    if (b.recipientId === u.id || !await allowed(u.id, b.recipientId))
        return fail(res, 'CALL_UNAVAILABLE', 'Call is unavailable for this account or recipient', 403);
    const active = await dbQuery('SELECT id FROM call_requests WHERE (caller_id=? OR recipient_id=?) AND status IN (\'ringing\',\'accepted\') LIMIT 1', [u.id, u.id]);
    if (active[0])
        return fail(res, 'ACTIVE_CALL_EXISTS', 'An active call already exists', 409);
    const x = await dbQuery('INSERT INTO call_requests(caller_id,recipient_id,status,call_type) VALUES(?,?,\'ringing\',?)', [u.id, b.recipientId, b.callType]);
    res.status(201).json({ data: { id: x.insertId, status: 'ringing' } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid call request');
    next(e);
} });
r.get('/incoming', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    res.json({ data: await dbQuery('SELECT c.id,c.caller_id,c.call_type,c.created_at,p.display_name FROM call_requests c JOIN profiles p ON p.user_id=c.caller_id WHERE c.recipient_id=? AND c.status=\'ringing\' AND c.created_at>DATE_SUB(UTC_TIMESTAMP(),INTERVAL 60 SECOND) ORDER BY c.created_at DESC', [u.id]) });
}
catch (e) {
    next(e);
} });
r.patch('/:id/status', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ status: z.enum(['accepted', 'declined', 'cancelled', 'ended']) }).parse(req.body || {});
    const x = await dbQuery('SELECT * FROM call_requests WHERE id=? AND (caller_id=? OR recipient_id=?) LIMIT 1', [req.params.id, u.id, u.id]);
    if (!x[0])
        return fail(res, 'NOT_FOUND', 'Call request not found', 404);
    const old = x[0].status;
    const valid = (old === 'ringing' && ['accepted', 'declined', 'cancelled'].includes(b.status)) || (old === 'accepted' && b.status === 'ended');
    if (!valid)
        return fail(res, 'INVALID_TRANSITION', 'Invalid call state transition', 409);
    await dbTransaction(async (c) => { await c.execute('UPDATE call_requests SET status=?,accepted_at=IF(?=\'accepted\',UTC_TIMESTAMP(),accepted_at),ended_at=IF(?=\'ended\',UTC_TIMESTAMP(),ended_at) WHERE id=? AND status=?', [b.status, b.status, b.status, req.params.id, old]); if (b.status === 'accepted')
        await c.execute('INSERT INTO call_sessions(request_id,room_name,status) VALUES(?,?,\'connecting\')', [req.params.id, `flirra-call-${req.params.id}`]); });
    res.json({ data: { updated: true, status: b.status } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid call status');
    next(e);
} });
r.post('/:id/token', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const lk = await resolveIntegration('livekit');
    if (!lk.serverUrl || !lk.apiKey || !lk.apiSecret || lk.enabled === 'false')
        return fail(res, 'LIVEKIT_NOT_CONFIGURED', 'LiveKit is not configured', 503);
    const x = await dbQuery('SELECT c.id,c.caller_id,c.recipient_id,s.room_name,c.status FROM call_requests c JOIN call_sessions s ON s.request_id=c.id WHERE c.id=? AND (c.caller_id=? OR c.recipient_id=?) AND c.status=\'accepted\' LIMIT 1', [req.params.id, u.id, u.id]);
    if (!x[0])
        return fail(res, 'CALL_ACCESS_DENIED', 'Call access denied', 403);
    const token = new AccessToken(lk.apiKey, lk.apiSecret, { identity: `user-${u.id}`, ttl: '10m' });
    token.addGrant({ roomJoin: true, room: x[0].room_name, canPublish: true, canSubscribe: true });
    res.json({ data: { url: lk.serverUrl, token: await token.toJwt(), room: x[0].room_name } });
}
catch (e) {
    next(e);
} });
r.get('/history', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    res.json({ data: await dbQuery('SELECT c.id,c.caller_id,c.recipient_id,? viewer_id,c.status,c.call_type,c.created_at,c.ended_at,s.connected_at,s.ended_at session_ended_at,s.duration_seconds,p.display_name other_name FROM call_requests c LEFT JOIN call_sessions s ON s.request_id=c.id LEFT JOIN profiles p ON p.user_id=IF(c.caller_id=?,c.recipient_id,c.caller_id) WHERE c.caller_id=? OR c.recipient_id=? ORDER BY c.created_at DESC LIMIT 100', [u.id, u.id, u.id, u.id]) });
}
catch (e) {
    next(e);
} });
export default r;
