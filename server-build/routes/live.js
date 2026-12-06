import { Router } from 'express';
import { z } from 'zod';
import { AccessToken } from 'livekit-server-sdk';
import { dbConfigured, env } from '../config/env.js';
import { dbQuery } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
import { resolveIntegration } from '../integrations/config.js';
const r = Router();
const fail = (res, c, m, s = 400) => res.status(s).json({ error: { code: c, message: m } });
async function current(req, res) { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Live streams are temporarily unavailable', 503);
    return null;
} const u = await getSessionUser(req); if (!u)
    fail(res, 'UNAUTHENTICATED', 'Authentication required', 401); return u; }
r.get('/live-streams', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Live streams are temporarily unavailable', 503);
    const sort = String(req.query.sort || 'new');
    const order = sort === 'popular' ? 'viewer_count DESC,started_at DESC' : 'started_at DESC';
    const rows = await dbQuery(`SELECT s.id,s.host_user_id,s.title,s.description,s.room_name,s.visibility,s.started_at,p.display_name,COALESCE(v.viewer_count,0) viewer_count FROM live_streams s JOIN profiles p ON p.user_id=s.host_user_id LEFT JOIN (SELECT stream_id,COUNT(*) viewer_count FROM live_stream_viewers WHERE left_at IS NULL GROUP BY stream_id) v ON v.stream_id=s.id WHERE s.status='live' AND (s.visibility='public' OR s.visibility='followers') ORDER BY ${order} LIMIT 50`);
    res.json({ data: rows });
}
catch (e) {
    next(e);
} });
r.post('/live-streams', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    if (!env.LIVEKIT_URL || !env.LIVEKIT_API_KEY || !env.LIVEKIT_API_SECRET)
        return fail(res, 'LIVEKIT_NOT_CONFIGURED', 'Live streaming is not configured', 503);
    const b = z.object({ title: z.string().trim().min(2).max(160), description: z.string().trim().max(1000).optional(), visibility: z.enum(['public', 'followers']).default('public') }).parse(req.body || {});
    const active = await dbQuery('SELECT id FROM live_streams WHERE host_user_id=? AND status IN (\'starting\',\'live\') LIMIT 1', [u.id]);
    if (active[0])
        return fail(res, 'ACTIVE_STREAM_EXISTS', 'You already have an active stream', 409);
    const room = `flirra-live-${u.id}-${Date.now()}`;
    const x = await dbQuery('INSERT INTO live_streams(host_user_id,title,description,visibility,status,room_name,started_at) VALUES(?,?,?,?,\'starting\',?,UTC_TIMESTAMP())', [u.id, b.title, b.description || null, b.visibility, room]);
    res.status(201).json({ data: { id: x.insertId, room, status: 'starting' } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid stream details');
    next(e);
} });
r.post('/live-streams/:id/token', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const lk = await resolveIntegration('livekit');
    if (!lk.serverUrl || !lk.apiKey || !lk.apiSecret || lk.enabled === 'false')
        return fail(res, 'LIVEKIT_NOT_CONFIGURED', 'Live streaming is not configured', 503);
    const rows = await dbQuery('SELECT id,host_user_id,room_name,status FROM live_streams WHERE id=? AND status IN (\'starting\',\'live\')', [req.params.id]);
    if (!rows[0])
        return fail(res, 'STREAM_UNAVAILABLE', 'Stream is not available', 404);
    const host = Number(rows[0].host_user_id) === Number(u.id);
    const token = new AccessToken(lk.apiKey, lk.apiSecret, { identity: `user-${u.id}`, ttl: '10m' });
    token.addGrant({ roomJoin: true, room: rows[0].room_name, canPublish: host, canSubscribe: true });
    if (!host)
        await dbQuery('INSERT INTO live_stream_viewers(stream_id,user_id) VALUES(?,?) ON DUPLICATE KEY UPDATE joined_at=UTC_TIMESTAMP(),left_at=NULL', [req.params.id, u.id]);
    res.json({ data: { url: lk.serverUrl, token: await token.toJwt(), room: rows[0].room_name, host } });
}
catch (e) {
    next(e);
} });
r.patch('/live-streams/:id/connected', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const x = await dbQuery('UPDATE live_streams SET status=\'live\' WHERE id=? AND host_user_id=? AND status=\'starting\'', [req.params.id, u.id]);
    res.json({ data: { connected: Boolean(x.affectedRows) } });
}
catch (e) {
    next(e);
} });
r.patch('/live-streams/:id/end', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const x = await dbQuery('UPDATE live_streams SET status=\'ended\',ended_at=UTC_TIMESTAMP() WHERE id=? AND host_user_id=? AND status IN (\'starting\',\'live\')', [req.params.id, u.id]);
    if (!x.affectedRows)
        return fail(res, 'STREAM_NOT_FOUND', 'Active stream not found', 404);
    await dbQuery('UPDATE live_stream_viewers SET left_at=UTC_TIMESTAMP() WHERE stream_id=? AND left_at IS NULL', [req.params.id]);
    res.json({ data: { ended: true } });
}
catch (e) {
    next(e);
} });
r.get('/live-streams/:id/chat', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const rows = await dbQuery('SELECT m.id,m.body,m.created_at,p.display_name FROM live_stream_messages m JOIN profiles p ON p.user_id=m.user_id WHERE m.stream_id=? ORDER BY m.id DESC LIMIT 100', [req.params.id]);
    res.json({ data: rows.reverse() });
}
catch (e) {
    next(e);
} });
r.post('/live-streams/:id/chat', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ body: z.string().trim().min(1).max(1000) }).parse(req.body || {});
    const active = await dbQuery('SELECT id FROM live_streams WHERE id=? AND status=\'live\'', [req.params.id]);
    if (!active[0])
        return fail(res, 'STREAM_UNAVAILABLE', 'Stream is not live', 409);
    const x = await dbQuery('INSERT INTO live_stream_messages(stream_id,user_id,body) VALUES(?,?,?)', [req.params.id, u.id, b.body]);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid chat message');
    next(e);
} });
export default r;
