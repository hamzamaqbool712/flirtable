import { Router } from 'express';
import { z } from 'zod';
import { dbConfigured } from '../config/env.js';
import { dbQuery } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
const r = Router();
const fail = (res, c, m, s = 400) => res.status(s).json({ error: { code: c, message: m } });
async function current(req, res) { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL to load profiles', 503);
    return null;
} const u = await getSessionUser(req); if (!u)
    fail(res, 'UNAUTHENTICATED', 'Authentication required', 401); return u; }
r.get('/discover', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL to discover users', 503);
    const q = String(req.query.q || '').trim(), gender = String(req.query.gender || '').trim(), country = String(req.query.country || '').trim(), online = String(req.query.online || '') === 'true', minAge = Math.max(18, Number(req.query.minAge) || 18), maxAge = Math.min(120, Number(req.query.maxAge) || 120), page = Math.max(1, Number(req.query.page) || 1), size = Math.min(50, Math.max(1, Number(req.query.pageSize) || 24)), offset = (page - 1) * size, me = await getSessionUser(req);
    const params = [me?.id || 0, `%${q}%`, `%${q}%`, gender || null, country || null, minAge, maxAge, online ? 'online' : null, size, offset];
    const data = await dbQuery('SELECT u.id,p.display_name,p.date_of_birth,TIMESTAMPDIFF(YEAR,p.date_of_birth,CURDATE()) age,p.gender,p.country,p.location,p.bio,COALESCE(pr.status,\'offline\') online_status,pr.last_seen_at,CASE WHEN u.email_verified_at IS NULL THEN 0 ELSE 1 END verified FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN presence pr ON pr.user_id=u.id LEFT JOIN user_blocks b ON (b.user_id=? AND b.blocked_user_id=u.id) WHERE u.role=\'user\' AND u.status=\'active\' AND u.is_adult_verified=TRUE AND b.user_id IS NULL AND (p.display_name LIKE ? OR p.country LIKE ?) AND (? IS NULL OR p.gender=?) AND (? IS NULL OR p.country=?) AND TIMESTAMPDIFF(YEAR,p.date_of_birth,CURDATE()) BETWEEN ? AND ? AND (? IS NULL OR pr.status=?) ORDER BY pr.status=\'online\' DESC,u.created_at DESC LIMIT ? OFFSET ?', [me?.id || 0, `%${q}%`, `%${q}%`, gender || null, gender || null, country || null, country || null, minAge, maxAge, online ? 'online' : null, online ? 'online' : null, size, offset]);
    res.json({ data, pagination: { page, pageSize: size } });
}
catch (e) {
    next(e);
} });
r.get('/profiles/:id', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const rows = await dbQuery('SELECT u.id,p.display_name,p.date_of_birth,TIMESTAMPDIFF(YEAR,p.date_of_birth,CURDATE()) age,p.gender,p.country,p.location,p.bio,p.interests,p.languages,u.email_verified_at,pr.status online_status,pr.last_seen_at FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN presence pr ON pr.user_id=u.id WHERE u.id=? AND u.role=\'user\' AND u.status=\'active\' AND u.is_adult_verified=TRUE', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Profile not found', 404);
    res.json({ data: { ...rows[0], photos: await dbQuery('SELECT id,url,sort_order FROM user_photos WHERE user_id=? ORDER BY sort_order,id', [req.params.id]), stories: await dbQuery('SELECT id,media_url,expires_at,viewer_count FROM stories WHERE user_id=? AND expires_at>UTC_TIMESTAMP() ORDER BY created_at DESC', [req.params.id]) } });
}
catch (e) {
    next(e);
} });
r.patch('/profiles/me', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ displayName: z.string().trim().min(2).max(80).optional(), gender: z.string().max(40).optional(), bio: z.string().max(2000).optional(), country: z.string().max(80).optional(), location: z.string().max(160).optional(), interests: z.array(z.string().max(40)).max(50).optional(), languages: z.array(z.string().max(40)).max(20).optional() }).parse(req.body || {});
    await dbQuery('UPDATE profiles SET display_name=COALESCE(?,display_name),gender=COALESCE(?,gender),bio=COALESCE(?,bio),country=COALESCE(?,country),location=COALESCE(?,location),interests=COALESCE(?,interests),languages=COALESCE(?,languages) WHERE user_id=?', [b.displayName || null, b.gender || null, b.bio || null, b.country || null, b.location || null, b.interests ? JSON.stringify(b.interests) : null, b.languages ? JSON.stringify(b.languages) : null, u.id]);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid profile data');
    next(e);
} });
r.post('/follows/:id', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const id = Number(req.params.id);
    if (!Number.isSafeInteger(id) || id === u.id)
        return fail(res, 'INVALID_TARGET', 'Invalid follow target', 422);
    const blocked = await dbQuery('SELECT 1 FROM user_blocks WHERE (user_id=? AND blocked_user_id=?) OR (user_id=? AND blocked_user_id=?)', [u.id, id, id, u.id]);
    if (blocked.length)
        return fail(res, 'BLOCKED', 'Following is unavailable', 403);
    await dbQuery('INSERT IGNORE INTO follows(follower_id,followed_id) VALUES(?,?)', [u.id, id]);
    res.status(201).json({ data: { following: true } });
}
catch (e) {
    next(e);
} });
r.delete('/follows/:id', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('DELETE FROM follows WHERE follower_id=? AND followed_id=?', [u.id, req.params.id]);
    res.json({ data: { following: false } });
}
catch (e) {
    next(e);
} });
r.get('/follows/:kind', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const followers = req.params.kind === 'followers';
    if (!followers && req.params.kind !== 'following')
        return fail(res, 'INVALID_KIND', 'Invalid follow list');
    const source = followers ? 'follower_id' : 'followed_id', target = followers ? 'followed_id' : 'follower_id';
    res.json({ data: await dbQuery(`SELECT u.id,p.display_name,p.country FROM follows f JOIN users u ON u.id=f.${target} LEFT JOIN profiles p ON p.user_id=u.id WHERE f.${source}=? ORDER BY f.created_at DESC`, [u.id]) });
}
catch (e) {
    next(e);
} });
r.patch('/presence/heartbeat', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('INSERT INTO presence(user_id,status,last_seen_at) VALUES(?,\'online\',UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE status=\'online\',last_seen_at=UTC_TIMESTAMP()', [u.id]);
    res.json({ data: { status: 'online' } });
}
catch (e) {
    next(e);
} });
r.post('/stories', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ mediaUrl: z.string().url().max(500), privacy: z.enum(['everyone', 'followers', 'private']).default('everyone') }).parse(req.body || {});
    const x = await dbQuery('INSERT INTO stories(user_id,media_url,privacy,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR))', [u.id, b.mediaUrl, b.privacy]);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid story');
    next(e);
} });
r.delete('/stories/:id', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('DELETE FROM stories WHERE id=? AND user_id=?', [req.params.id, u.id]);
    res.json({ data: { deleted: true } });
}
catch (e) {
    next(e);
} });
r.get('/stories/:id', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const rows = await dbQuery('SELECT s.*,f.follower_id FROM stories s LEFT JOIN follows f ON f.followed_id=s.user_id AND f.follower_id=? WHERE s.id=? AND s.expires_at>UTC_TIMESTAMP() AND (s.privacy=\'everyone\' OR s.user_id=? OR (s.privacy=\'followers\' AND f.follower_id IS NOT NULL))', [u.id, req.params.id, u.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Story unavailable', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} });
r.post('/stories/:id/view', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const rows = await dbQuery('SELECT user_id FROM stories WHERE id=? AND expires_at>UTC_TIMESTAMP()', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Story unavailable', 404);
    await dbQuery('INSERT IGNORE INTO story_views(story_id,viewer_id) VALUES(?,?)', [req.params.id, u.id]);
    await dbQuery('UPDATE stories SET viewer_count=(SELECT COUNT(*) FROM story_views WHERE story_id=?) WHERE id=?', [req.params.id, req.params.id]);
    res.json({ data: { viewed: true } });
}
catch (e) {
    next(e);
} });
r.get('/stories/:id/viewers', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const own = await dbQuery('SELECT id FROM stories WHERE id=? AND user_id=?', [req.params.id, u.id]);
    if (!own[0])
        return fail(res, 'FORBIDDEN', 'Only the story owner can view viewers', 403);
    res.json({ data: await dbQuery('SELECT v.viewer_id,p.display_name,v.viewed_at FROM story_views v JOIN profiles p ON p.user_id=v.viewer_id WHERE v.story_id=? ORDER BY v.viewed_at DESC', [req.params.id]) });
}
catch (e) {
    next(e);
} });
export default r;
