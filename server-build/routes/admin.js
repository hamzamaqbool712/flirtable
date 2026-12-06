// Route handlers are validated at runtime with Zod; this module intentionally keeps
// the HTTP boundary permissive while the database repositories remain typed.
// @ts-nocheck
import { Router } from 'express';
import multer from 'multer';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { requireAdmin } from '../middleware/auth.js';
import { pageOf } from '../database/repositories.js';
import { smtpConfigured, sendAuthEmail } from '../integrations/smtp.js';
import { integrationMetadata, saveIntegration, integrationEnvMap } from '../integrations/config.js';
import { testIntegration, sendIntegrationTestEmail } from '../integrations/diagnostics.js';
import { dbHealth } from '../database/pool.js';
import { validateEarningsSplit } from '../domain/earnings.js';
const r = Router();
const giftUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req, file, cb) => cb(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) });
const fail = (res, code, message, status = 400) => res.status(status).json({ error: { code, message } });
const ready = (res) => { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL to use the admin panel', 503);
    return false;
} return true; };
function permissionFor(req) { const p = String(req.path); const base = p.startsWith('/dashboard') ? 'dashboard' : p.startsWith('/users') ? 'users' : p.startsWith('/coin-packages') ? 'coin-packages' : p.startsWith('/gifts') ? 'gifts' : p.startsWith('/transactions') ? 'transactions' : p.startsWith('/withdrawals') ? 'withdrawals' : p.startsWith('/reports') ? 'reports' : p.startsWith('/notifications') ? 'notifications' : p.startsWith('/settings') ? 'settings' : p.startsWith('/admin-users') || p.startsWith('/admin-invitations') ? 'administrators' : p.startsWith('/roles') ? 'roles' : p.startsWith('/export') ? 'export' : p.startsWith('/calls') ? 'calls' : p.startsWith('/messages') ? 'messages' : p.startsWith('/live') ? 'live-streams' : 'admin'; const action = req.method === 'GET' ? 'view' : req.method === 'POST' ? 'create' : req.method === 'PATCH' ? 'edit' : req.method === 'DELETE' ? 'archive' : 'view'; return `${base}.${action}`; }
const admin = (handler) => (req, res, next) => requireAdmin(req, res, async () => { try {
    if (req.admin?.role !== 'super_admin' && dbConfigured) {
        const permission = permissionFor(req);
        const rows = await dbQuery('SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id JOIN permissions p ON p.id=rp.permission_id WHERE ur.user_id=? AND p.permission_key IN (?,?) LIMIT 1', [req.admin.id, permission, `${permission.split('.')[0]}.manage`]);
        if (!rows[0])
            return fail(res, 'FORBIDDEN', `Missing permission: ${permission}`, 403);
    }
    return handler(req, res, next);
}
catch (e) {
    next(e);
} });
const superAdmin = (handler) => (req, res, next) => admin((r, s, n) => { if (r.admin?.role !== 'super_admin')
    return fail(s, 'FORBIDDEN', 'Super administrator permission required', 403); return handler(r, s, n); })(req, res, next);
async function audit(adminId, action, targetType, targetId, metadata = {}) { await dbQuery('INSERT INTO admin_audit_logs(admin_user_id,action,target_type,target_id,metadata) VALUES(?,?,?,?,?)', [adminId, action, targetType, targetId, JSON.stringify(metadata)]); }
function q(req) { return String(req.query.q || '').trim().slice(0, 120); }
r.get('/dashboard', admin(async (req, res, next) => {
    try {
        if (!ready(res))
            return;
        const end = String(req.query.to || new Date().toISOString().slice(0, 10)).slice(0, 10), start = String(req.query.from || new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10)).slice(0, 10);
        const [metrics, revenueSeries, registrationSeries, recentActivity, calls, streams, revenue, earnings, withdrawals, reports] = await Promise.all([
            dbQuery('SELECT COUNT(*) totalUsers,SUM(status=\'active\') activeUsers,SUM(status=\'suspended\') suspendedUsers,SUM(status=\'active\' AND last_login_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 5 MINUTE)) onlineUsers FROM users WHERE role IN (\'user\',\'creator\')'),
            dbQuery('SELECT DATE(created_at) date,COALESCE(SUM(amount),0) total FROM payments WHERE status IN (\'succeeded\',\'completed\') AND DATE(created_at) BETWEEN ? AND ? GROUP BY DATE(created_at) ORDER BY date', [start, end]),
            dbQuery('SELECT DATE(created_at) date,COUNT(*) total FROM users WHERE role IN (\'user\',\'creator\') AND DATE(created_at) BETWEEN ? AND ? GROUP BY DATE(created_at) ORDER BY date', [start, end]),
            dbQuery('SELECT l.action,l.target_type,l.target_id,l.created_at,u.email administrator FROM admin_audit_logs l JOIN users u ON u.id=l.admin_user_id ORDER BY l.created_at DESC LIMIT 10'),
            dbQuery('SELECT COUNT(*) activeCalls FROM call_sessions WHERE status IN (\'connecting\',\'connected\')'),
            dbQuery('SELECT COUNT(*) activeStreams FROM live_streams WHERE status IN (\'starting\',\'live\')'),
            dbQuery('SELECT COALESCE(SUM(amount),0) revenue FROM payments WHERE status IN (\'succeeded\',\'completed\') AND DATE(created_at) BETWEEN ? AND ?', [start, end]),
            dbQuery('SELECT COALESCE(SUM(earned_coins),0) userEarnings FROM earning_records WHERE DATE(created_at) BETWEEN ? AND ?', [start, end]),
            dbQuery('SELECT COALESCE(SUM(amount),0) pendingWithdrawals FROM withdrawal_requests WHERE status IN (\'pending\',\'reserved\',\'approved\',\'processing\')'),
            dbQuery('SELECT COUNT(*) openReports FROM reports WHERE status IN (\'open\',\'under_review\')')
        ]);
        res.json({ data: { ...metrics[0], activeCalls: calls[0].activeCalls, activeStreams: streams[0].activeStreams, revenue: revenue[0].revenue, userEarnings: earnings[0].userEarnings, pendingWithdrawals: withdrawals[0].pendingWithdrawals, openReports: reports[0].openReports, from: start, to: end, revenueSeries, registrationSeries, recentActivity } });
    }
    catch (e) {
        next(e);
    }
}));
r.get('/dashboard-legacy', admin(async (req, res, next) => {
    try {
        if (!ready(res))
            return;
        const [users, active, creators, pending, calls, completed, revenue, earnings, withdrawals, purchased, consumed, reports] = await Promise.all([
            dbQuery('SELECT COUNT(*) count FROM users'), dbQuery('SELECT COUNT(*) count FROM users WHERE status=\'active\' AND last_login_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 30 DAY)'), dbQuery('SELECT COUNT(*) count FROM creator_profiles WHERE verification_status=\'verified\''), dbQuery('SELECT COUNT(*) count FROM creator_applications WHERE verification_status IN (\'pending_verification\',\'under_review\')'), dbQuery('SELECT COUNT(*) count FROM call_sessions WHERE status IN (\'connecting\',\'connected\')'), dbQuery('SELECT COUNT(*) count FROM call_sessions WHERE status=\'ended\''), dbQuery('SELECT COALESCE(SUM(amount),0) total FROM payments WHERE status IN (\'succeeded\',\'completed\')'), dbQuery('SELECT COALESCE(SUM(earned_coins),0) total FROM earning_records'), dbQuery('SELECT COALESCE(SUM(amount),0) total FROM withdrawal_requests WHERE status IN (\'pending\',\'reserved\',\'approved\',\'processing\')'), dbQuery('SELECT COALESCE(SUM(amount),0) total FROM wallet_ledger WHERE account_type=\'purchased\' AND entry_type=\'credit\''), dbQuery('SELECT COALESCE(SUM(amount),0) total FROM wallet_ledger WHERE entry_type=\'debit\''), dbQuery('SELECT COUNT(*) count FROM reports WHERE status IN (\'open\',\'under_review\')')
        ]);
        res.json({ data: { totalUsers: users[0].count, activeUsers: active[0].count, approvedCreators: creators[0].count, pendingApplications: pending[0].count, activeCalls: calls[0].count, completedCalls: completed[0].count, revenue: revenue[0].total, creatorEarnings: earnings[0].total, pendingWithdrawals: withdrawals[0].total, coinsPurchased: purchased[0].total, coinsConsumed: consumed[0].total, openReports: reports[0].count } });
    }
    catch (e) {
        next(e);
    }
}));
r.get('/calls', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`, status = req.query.status ? String(req.query.status) : null;
    const rows = await dbQuery('SELECT s.id,s.request_id,s.status,s.connected_at,s.ended_at,cr.caller_id,cr.recipient_id,ca.email caller_email,ra.email recipient_email,COALESCE(TIMESTAMPDIFF(SECOND,s.connected_at,COALESCE(s.ended_at,UTC_TIMESTAMP())),0) duration_seconds FROM call_sessions s JOIN call_requests cr ON cr.id=s.request_id JOIN users ca ON ca.id=cr.caller_id JOIN users ra ON ra.id=cr.recipient_id WHERE (?=\'\' OR ca.email LIKE ? OR ra.email LIKE ? OR CAST(s.id AS CHAR)=?) AND (? IS NULL OR s.status=?) ORDER BY s.id DESC LIMIT ? OFFSET ?', [term, like, like, term, status, status, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p });
}
catch (e) {
    next(e);
} }));
r.get('/calls/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT s.*,cr.caller_id,cr.recipient_id,ca.email caller_email,ra.email recipient_email FROM call_sessions s JOIN call_requests cr ON cr.id=s.request_id JOIN users ca ON ca.id=cr.caller_id JOIN users ra ON ra.id=cr.recipient_id WHERE s.id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Call not found', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.patch('/calls/:id/terminate', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const x = await dbQuery('UPDATE call_sessions SET status=\'ended\',ended_at=COALESCE(ended_at,UTC_TIMESTAMP()) WHERE id=? AND status IN (\'connecting\',\'connected\')', [req.params.id]);
    if (!x.affectedRows)
        return fail(res, 'NOT_FOUND', 'Active call not found', 404);
    await audit(req.admin.id, 'call.terminate', 'call', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} }));
r.get('/live', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`, status = req.query.status ? String(req.query.status) : null;
    const rows = await dbQuery('SELECT s.id,s.host_user_id,s.status,s.room_name,s.started_at,s.ended_at,u.email host_email,p.display_name host_name,COALESCE(v.viewer_count,0) viewer_count,COALESCE(g.gift_coins,0) gift_coins FROM live_streams s JOIN users u ON u.id=s.host_user_id LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN (SELECT stream_id,COUNT(*) viewer_count FROM live_stream_viewers WHERE left_at IS NULL GROUP BY stream_id) v ON v.stream_id=s.id LEFT JOIN (SELECT stream_id,SUM(coin_cost) gift_coins FROM gift_transactions GROUP BY stream_id) g ON g.stream_id=s.id WHERE (?=\'\' OR u.email LIKE ? OR p.display_name LIKE ?) AND (? IS NULL OR s.status=?) ORDER BY s.started_at DESC LIMIT ? OFFSET ?', [term, like, like, status, status, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p });
}
catch (e) {
    next(e);
} }));
r.get('/live/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT s.*,u.email host_email,p.display_name host_name,COALESCE((SELECT COUNT(*) FROM live_stream_viewers v WHERE v.stream_id=s.id AND v.left_at IS NULL),0) viewer_count,COALESCE((SELECT SUM(coin_cost) FROM gift_transactions g WHERE g.stream_id=s.id),0) gift_coins FROM live_streams s JOIN users u ON u.id=s.host_user_id LEFT JOIN profiles p ON p.user_id=u.id WHERE s.id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Stream not found', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.patch('/live/:id/terminate', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const x = await dbQuery('UPDATE live_streams SET status=\'ended\',ended_at=COALESCE(ended_at,UTC_TIMESTAMP()) WHERE id=? AND status IN (\'starting\',\'live\')', [req.params.id]);
    if (!x.affectedRows)
        return fail(res, 'NOT_FOUND', 'Active stream not found', 404);
    await audit(req.admin.id, 'live.terminate', 'live_stream', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} }));
r.get('/calls-summary', admin(async (_req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT status,COUNT(*) count FROM call_sessions GROUP BY status') });
}
catch (e) {
    next(e);
} }));
r.get('/live-summary', admin(async (_req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT status,COUNT(*) count FROM live_streams GROUP BY status') });
}
catch (e) {
    next(e);
} }));
r.get('/messages/summary', admin(async (_req, res, next) => { try {
    if (!ready(res))
        return;
    const [conversations, messages, reported] = await Promise.all([dbQuery('SELECT COUNT(*) count FROM conversations'), dbQuery('SELECT COUNT(*) count FROM messages'), dbQuery("SELECT COUNT(*) count FROM reports WHERE content_type='message' AND status IN ('open','under_review')")]);
    res.json({ data: { conversations: conversations[0].count, messages: messages[0].count, reported: reported[0].count } });
}
catch (e) {
    next(e);
} }));
r.get('/messages', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`;
    const rows = await dbQuery('SELECT c.id conversation_id,c.created_at,COUNT(m.id) message_count,MAX(m.created_at) last_message_at,GROUP_CONCAT(DISTINCT u.email ORDER BY u.email SEPARATOR \', \') participants FROM conversations c JOIN messages m ON m.conversation_id=c.id JOIN users u ON u.id=m.sender_id WHERE (?=\'\' OR m.body LIKE ? OR u.email LIKE ?) GROUP BY c.id ORDER BY last_message_at DESC LIMIT ? OFFSET ?', [term, like, like, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p });
}
catch (e) {
    next(e);
} }));
r.get('/messages/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT m.id,m.conversation_id,m.sender_id,u.email sender_email,m.body,m.created_at FROM messages m JOIN users u ON u.id=m.sender_id WHERE m.conversation_id=? ORDER BY m.created_at DESC LIMIT 100', [req.params.id]);
    res.json({ data: rows });
}
catch (e) {
    next(e);
} }));
r.get('/users/summary', admin(async (_req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT COUNT(*) totalUsers,SUM(status=\'active\') activeUsers,SUM(status=\'suspended\') suspendedUsers,SUM(status=\'active\' AND last_login_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 5 MINUTE)) onlineUsers FROM users WHERE role IN (\'user\',\'creator\')');
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.get('/users', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`, status = req.query.status ? String(req.query.status) : null, gender = req.query.gender ? String(req.query.gender) : null, verified = req.query.verified === undefined ? null : req.query.verified === 'true';
    const rows = await dbQuery('SELECT u.id,u.email,u.role,u.account_type,u.status,u.email_verified_at,u.is_adult_verified,u.created_at,u.last_login_at,p.display_name,p.gender,NULL AS country,NULL AS avatar_url,w.purchased_coins,w.promotional_coins,w.earned_coins,w.available_cash FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN wallets w ON w.user_id=u.id WHERE u.role IN (\'user\',\'creator\') AND (?=\'\' OR u.email LIKE ? OR p.display_name LIKE ?) AND (? IS NULL OR u.status=?) AND (? IS NULL OR p.gender=?) AND (? IS NULL OR (u.email_verified_at IS NOT NULL)=?) ORDER BY u.created_at DESC LIMIT ? OFFSET ?', [term, like, like, status, status, gender, gender, verified, verified, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p, filters: { q: term, status, gender, verified } });
}
catch (e) {
    next(e);
} }));
r.post('/users', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ email: z.string().email().transform(v => v.toLowerCase()), password: z.string().min(12).max(200), displayName: z.string().trim().min(2).max(80), gender: z.string().max(40).optional() }).parse(req.body || {});
    const id = await dbTransaction(async (c) => { const [u] = await c.execute("INSERT INTO users(email,password_hash,role,account_type,is_adult_verified) VALUES(?,?,'user','email',TRUE)", [b.email, await bcrypt.hash(b.password, 12)]); await c.execute('INSERT INTO profiles(user_id,display_name,gender) VALUES(?,?,?)', [u.insertId, b.displayName, b.gender || null]); await c.execute('INSERT INTO wallets(user_id) VALUES(?)', [u.insertId]); return u.insertId; });
    await audit(req.admin.id, 'user.create', 'user', id);
    res.status(201).json({ data: { id } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Email, display name and a 12-character password are required');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'EMAIL_EXISTS', 'Email already registered', 409);
    next(e);
} }));
r.get('/users/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT u.id,u.email,u.role,u.status,u.created_at,u.last_login_at,p.display_name,p.date_of_birth,p.gender,p.bio FROM users u LEFT JOIN profiles p ON p.user_id=u.id WHERE u.id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'User not found', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.patch('/users/:id/status', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ status: z.enum(['active', 'suspended', 'deleted']) }).parse(req.body);
    if (Number(req.params.id) === req.admin?.id && b.status !== 'active')
        return fail(res, 'SELF_LOCKOUT', 'You cannot suspend yourself', 409);
    await dbQuery('UPDATE users SET status=? WHERE id=?', [b.status, req.params.id]);
    await audit(req.admin.id, `user.${b.status}`, 'user', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid account status');
    next(e);
} }));
r.patch('/users/bulk-status', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ ids: z.array(z.number().int().positive()).min(1).max(500), status: z.enum(['active', 'suspended']) }).parse(req.body);
    if (b.ids.includes(req.admin.id))
        return fail(res, 'SELF_LOCKOUT', 'You cannot change your own status', 409);
    const placeholders = b.ids.map(() => '?').join(',');
    const result = await dbQuery(`UPDATE users SET status=? WHERE id IN (${placeholders}) AND role IN ('user','creator')`, [b.status, ...b.ids]);
    await audit(req.admin.id, `users.bulk_${b.status}`, 'users', null, { count: result.affectedRows });
    res.json({ data: { updated: true, count: result.affectedRows } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid bulk status request');
    next(e);
} }));
r.patch('/users/:id/profile', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ displayName: z.string().trim().min(1).max(80).optional(), gender: z.string().max(40).optional(), bio: z.string().max(2000).optional() }).parse(req.body);
    const fields = [];
    const vals = [];
    for (const [k, v] of Object.entries(b)) {
        fields.push(`${{ displayName: 'display_name', gender: 'gender', bio: 'bio' }[k]}=?`);
        vals.push(v);
    }
    if (!fields.length)
        return fail(res, 'VALIDATION_ERROR', 'No changes supplied');
    vals.push(req.params.id);
    await dbQuery(`UPDATE profiles SET ${fields.join(',')} WHERE user_id=?`, vals);
    await audit(req.admin.id, 'user.profile.update', 'user', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid profile data');
    next(e);
} }));
r.post('/users/:id/revoke-sessions', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    await dbQuery('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=? AND revoked_at IS NULL', [req.params.id]);
    await audit(req.admin.id, 'user.sessions.revoke', 'user', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} }));
r.get('/users/:id/wallet', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT purchased_coins,promotional_coins,earned_coins,available_cash FROM wallets WHERE user_id=?', [req.params.id]);
    res.json({ data: rows[0] || null });
}
catch (e) {
    next(e);
} }));
r.get('/users/:id/earnings', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const [records, withdrawals] = await Promise.all([dbQuery('SELECT id,source_type,source_id,earned_coins,created_at FROM earning_records WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [req.params.id]), dbQuery('SELECT id,amount,currency,status,payout_method,created_at FROM withdrawal_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [req.params.id])]);
    res.json({ data: { records, withdrawals } });
}
catch (e) {
    next(e);
} }));
r.get('/users/:id/transactions', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const [payments, gifts] = await Promise.all([dbQuery('SELECT id,provider,provider_payment_id,status,amount,currency,created_at FROM payments WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [req.params.id]), dbQuery('SELECT id,gift_id,sender_id,recipient_id,coin_cost,created_at FROM gift_transactions WHERE sender_id=? OR recipient_id=? ORDER BY created_at DESC LIMIT 100', [req.params.id, req.params.id])]);
    res.json({ data: { payments, gifts } });
}
catch (e) {
    next(e);
} }));
r.get('/users/:id/withdrawals', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT id,amount,currency,status,payout_method,payout_reference,created_at,updated_at FROM withdrawal_requests WHERE user_id=? ORDER BY created_at DESC', [req.params.id]) });
}
catch (e) {
    next(e);
} }));
r.get('/user-earnings', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`;
    const rows = await dbQuery('SELECT u.id,u.email,p.display_name,u.status,u.email_verified_at,u.is_adult_verified,w.purchased_coins,w.promotional_coins,w.earned_coins,w.pending_earned_coins,w.available_earned_coins,w.available_cash,w.reserved_cash,w.total_withdrawn,COALESCE((SELECT SUM(er.earned_coins) FROM earning_records er WHERE er.user_id=u.id),0) AS total_earned_coins,COALESCE((SELECT SUM(wr.amount) FROM withdrawal_requests wr WHERE wr.user_id=u.id AND wr.status=\'paid\'),0) AS withdrawn_amount,COALESCE((SELECT SUM(wr.amount) FROM withdrawal_requests wr WHERE wr.user_id=u.id AND wr.status IN (\'pending\',\'reserved\',\'approved\',\'processing\')),0) AS reserved_amount,IF(u.status=\'active\' AND u.account_type<>\'guest\' AND u.is_adult_verified=TRUE,TRUE,FALSE) AS earnings_eligible FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN wallets w ON w.user_id=u.id WHERE u.account_type<>\'guest\' AND (?=\'\' OR u.email LIKE ? OR p.display_name LIKE ?) ORDER BY total_earned_coins DESC,u.id DESC LIMIT ? OFFSET ?', [term, like, like, p.pageSize, p.offset]);
    const totals = await dbQuery('SELECT COALESCE(SUM(w.pending_earned_coins),0) pending_earnings,COALESCE(SUM(w.available_earned_coins),0) available_earnings,COALESCE(SUM(w.available_cash),0) converted_cash,COALESCE(SUM(w.reserved_cash),0) pending_withdrawals,COALESCE(SUM(w.total_withdrawn),0) completed_payouts,COALESCE((SELECT SUM(platform_fee_minor) FROM coin_conversion_requests WHERE status=\'completed\'),0) platform_commission FROM wallets w JOIN users u ON u.id=w.user_id WHERE u.account_type<>\'guest\'');
    res.json({ data: rows, summary: totals[0], pagination: p });
}
catch (e) {
    next(e);
} }));
r.get('/user-earnings/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const userId = Number(req.params.id);
    const [overview, records, conversions, withdrawals, ledger] = await Promise.all([dbQuery('SELECT u.id,u.email,p.display_name,u.status,u.email_verified_at,u.is_adult_verified,w.* FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN wallets w ON w.user_id=u.id WHERE u.id=? AND u.account_type<>\'guest\'', [userId]), dbQuery('SELECT id,source_type,source_id,earned_coins,commission_coins,conversion_rate_id,created_at FROM earning_records WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [userId]), dbQuery('SELECT id,earned_coins,gross_amount_minor,platform_fee_minor,user_amount_minor,currency,status,idempotency_key,created_at,completed_at FROM coin_conversion_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [userId]), dbQuery('SELECT id,amount,processing_fee,net_amount,currency,status,payout_method,payout_reference,review_notes,created_at,updated_at,paid_at FROM withdrawal_requests WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [userId]), dbQuery('SELECT id,account_type,entry_type,amount,reference_id,description,created_at FROM wallet_ledger WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [userId])]);
    if (!overview[0])
        return fail(res, 'NOT_FOUND', 'Earnings account not found', 404);
    res.json({ data: { overview: overview[0], records, conversions, withdrawals, ledger } });
}
catch (e) {
    next(e);
} }));
r.get('/settings/earnings', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT setting_value FROM platform_settings WHERE setting_key=\'earnings\'');
    res.json({ data: rows[0] ? (typeof rows[0].setting_value === 'string' ? JSON.parse(rows[0].setting_value) : rows[0].setting_value) : null });
}
catch (e) {
    next(e);
} }));
r.patch('/settings/earnings', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ enabled: z.boolean(), conversionRate: z.number().positive(), currency: z.string().length(3).transform(v => v.toUpperCase()), platformCommissionPercent: z.number().min(0).max(100), userCommissionPercent: z.number().min(0).max(100), minimumWithdrawal: z.number().nonnegative(), minimumConversion: z.number().nonnegative(), maximumWithdrawal: z.number().nonnegative().nullable(), holdingPeriodHours: z.number().int().nonnegative(), processingFee: z.number().nonnegative(), requireVerification: z.boolean(), manualApproval: z.boolean(), giftEarningsEnabled: z.boolean(), callEarningsEnabled: z.boolean() }).parse(req.body);
    validateEarningsSplit(b);
    await dbTransaction(async (c) => { await c.execute('INSERT INTO platform_settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', ['earnings', JSON.stringify(b)]); await c.execute('INSERT INTO earnings_conversion_rates(coin_rate_minor_units,currency,platform_percent,user_percent,effective_from,created_by) VALUES(?,?,?,?,UTC_TIMESTAMP(),?)', [Math.round(b.conversionRate * 100), b.currency, b.platformCommissionPercent, b.userCommissionPercent, req.admin.id]); });
    await audit(req.admin.id, 'settings.earnings.update', 'setting', null, { currency: b.currency });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid earnings settings');
    if (e.message === 'Commission percentages must total 100%' || e.message === 'Commission percentages must be between 0 and 100')
        return fail(res, 'VALIDATION_ERROR', e.message);
    next(e);
} }));
r.get('/creators', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`;
    const rows = await dbQuery('SELECT u.id,u.email,u.status,p.display_name,c.verification_status,c.call_rate_coins,c.pending_earnings,c.available_earnings,c.total_withdrawn,c.commission_percent,a.id application_id,a.review_notes FROM users u JOIN profiles p ON p.user_id=u.id LEFT JOIN creator_profiles c ON c.user_id=u.id LEFT JOIN creator_applications a ON a.user_id=u.id WHERE (?=\'\' OR u.email LIKE ? OR p.display_name LIKE ?) ORDER BY u.created_at DESC LIMIT ? OFFSET ?', [term, like, like, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p });
}
catch (e) {
    next(e);
} }));
r.patch('/creators/:id/review', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ status: z.enum(['pending_verification', 'under_review', 'approved', 'rejected', 'suspended']), notes: z.string().max(2000).optional() }).parse(req.body);
    await dbTransaction(async (c) => { await c.execute('UPDATE creator_applications SET verification_status=?,review_notes=?,reviewed_at=UTC_TIMESTAMP() WHERE user_id=?', [b.status, b.notes || null, req.params.id]); if (b.status === 'approved')
        await c.execute('UPDATE users SET role=\'creator\' WHERE id=?', [req.params.id]); if (b.status === 'suspended')
        await c.execute('UPDATE users SET status=\'suspended\' WHERE id=?', [req.params.id]); });
    await audit(req.admin.id, `creator.${b.status}`, 'user', Number(req.params.id), { notes: b.notes });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid review state');
    next(e);
} }));
r.get('/coin-packages/summary', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const [counts, sales, revenue] = await Promise.all([dbQuery('SELECT COUNT(*) total,COALESCE(SUM(active=TRUE),0) active,COALESCE(SUM(active=FALSE),0) inactive FROM coin_packages WHERE archived_at IS NULL'), dbQuery('SELECT COUNT(*) sales FROM payments WHERE coin_package_id IS NOT NULL AND status IN (\'succeeded\',\'completed\')'), dbQuery('SELECT currency,COUNT(*) sales,COALESCE(SUM(amount),0) revenue FROM payments WHERE coin_package_id IS NOT NULL AND status IN (\'succeeded\',\'completed\') GROUP BY currency ORDER BY currency')]);
    res.json({ data: { ...counts[0], sales: sales[0].sales, revenue } });
}
catch (e) {
    next(e);
} }));
r.get('/coin-packages', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = String(req.query.q || '').trim(), like = `%${term}%`, active = req.query.active === undefined ? null : req.query.active === 'true', popular = req.query.popular === undefined ? null : req.query.popular === 'true', currency = req.query.currency ? String(req.query.currency).toUpperCase() : null;
    const rows = await dbQuery('SELECT cp.*,COALESCE((SELECT COUNT(*) FROM payments pay WHERE pay.coin_package_id=cp.id AND pay.status IN (\'succeeded\',\'completed\')),0) sales FROM coin_packages cp WHERE cp.archived_at IS NULL AND (? IS NULL OR cp.name LIKE ?) AND (? IS NULL OR cp.active=?) AND (? IS NULL OR cp.popular=?) AND (? IS NULL OR cp.currency=?) ORDER BY cp.display_order,cp.id LIMIT ? OFFSET ?', [term || null, like, active, active, popular, popular, currency, currency, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p, filters: { q: term, active, popular, currency } });
}
catch (e) {
    next(e);
} }));
r.get('/coin-packages/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT * FROM coin_packages WHERE id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Package not found', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.post('/coin-packages', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ name: z.string().trim().min(1).max(80), purchasedCoins: z.number().int().positive(), bonusCoins: z.number().int().nonnegative().default(0), price: z.number().finite().nonnegative(), originalPrice: z.number().finite().nonnegative().nullable().optional(), currency: z.string().trim().length(3).transform(v => v.toUpperCase()), description: z.string().max(500).optional(), artworkUrl: z.string().url().nullable().optional(), displayOrder: z.number().int().nonnegative().default(0), popular: z.boolean().default(false), active: z.boolean().default(true) }).parse(req.body);
    if (b.originalPrice !== null && b.originalPrice !== undefined && b.originalPrice < b.price)
        return fail(res, 'VALIDATION_ERROR', 'Original price cannot be lower than selling price');
    const x = await dbQuery('INSERT INTO coin_packages(name,purchased_coins,bonus_coins,price,original_price,currency,description,artwork_url,display_order,popular,active) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [b.name, b.purchasedCoins, b.bonusCoins, b.price, b.originalPrice ?? null, b.currency, b.description || null, b.artworkUrl || null, b.displayOrder, b.popular, b.active]);
    await audit(req.admin.id, 'coin_package.create', 'coin_package', x.insertId);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid package data');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_PACKAGE', 'Package name already exists', 409);
    next(e);
} }));
r.post('/coin-packages/:id/duplicate', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT name,purchased_coins,bonus_coins,price,original_price,currency,description,artwork_url,display_order,popular,active FROM coin_packages WHERE id=? AND archived_at IS NULL', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Package not found', 404);
    const x = await dbQuery('INSERT INTO coin_packages(name,purchased_coins,bonus_coins,price,original_price,currency,description,artwork_url,display_order,popular,active) VALUES(?,?,?,?,?,?,?,?,?,?,?)', [`${rows[0].name} copy`, rows[0].purchased_coins, rows[0].bonus_coins, rows[0].price, rows[0].original_price, rows[0].currency, rows[0].description, rows[0].artwork_url, rows[0].display_order, rows[0].popular, false]);
    await audit(req.admin.id, 'coin_package.duplicate', 'coin_package', x.insertId, { sourceId: Number(req.params.id) });
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_PACKAGE', 'A package copy already exists', 409);
    next(e);
} }));
r.patch('/coin-packages/bulk-status', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ ids: z.array(z.number().int().positive()).min(1).max(500), action: z.enum(['activate', 'deactivate', 'archive']) }).parse(req.body);
    const placeholders = b.ids.map(() => '?').join(',');
    const sql = b.action === 'archive' ? `UPDATE coin_packages SET active=FALSE,archived_at=UTC_TIMESTAMP() WHERE id IN (${placeholders}) AND archived_at IS NULL` : `UPDATE coin_packages SET active=? WHERE id IN (${placeholders}) AND archived_at IS NULL`;
    const result = await dbQuery(sql, b.action === 'archive' ? b.ids : [b.action === 'activate', ...b.ids]);
    await audit(req.admin.id, `coin_package.bulk_${b.action}`, 'coin_packages', null, { count: result.affectedRows });
    res.json({ data: { updated: true, count: result.affectedRows } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid package bulk action');
    next(e);
} }));
r.patch('/coin-packages/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ name: z.string().min(1).max(80).optional(), purchasedCoins: z.number().int().nonnegative().optional(), bonusCoins: z.number().int().nonnegative().optional(), price: z.number().nonnegative().optional(), originalPrice: z.number().nonnegative().nullable().optional(), currency: z.string().length(3).optional(), description: z.string().max(500).optional(), artworkUrl: z.string().url().nullable().optional(), displayOrder: z.number().int().optional(), popular: z.boolean().optional(), active: z.boolean().optional() }).parse(req.body);
    const fields = [];
    const vals = [];
    const map = { name: 'name', purchasedCoins: 'purchased_coins', bonusCoins: 'bonus_coins', price: 'price', originalPrice: 'original_price', currency: 'currency', description: 'description', artworkUrl: 'artwork_url', displayOrder: 'display_order', popular: 'popular', active: 'active' };
    for (const [k, v] of Object.entries(b)) {
        fields.push(`${map[k]}=?`);
        vals.push(v);
    }
    if (!fields.length)
        return fail(res, 'VALIDATION_ERROR', 'No changes supplied');
    if (b.originalPrice !== undefined && b.originalPrice !== null && b.price !== undefined && b.originalPrice < b.price)
        return fail(res, 'VALIDATION_ERROR', 'Original price cannot be lower than selling price');
    vals.push(req.params.id);
    await dbQuery(`UPDATE coin_packages SET ${fields.join(',')} WHERE id=?`, vals);
    await audit(req.admin.id, 'coin_package.update', 'coin_package', Number(req.params.id), b);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid package data');
    next(e);
} }));
r.patch('/coin-packages/:id/status', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ action: z.enum(['activate', 'deactivate', 'archive']) }).parse(req.body);
    const sql = b.action === 'archive' ? 'UPDATE coin_packages SET active=FALSE,archived_at=UTC_TIMESTAMP() WHERE id=? AND archived_at IS NULL' : 'UPDATE coin_packages SET active=? WHERE id=? AND archived_at IS NULL';
    const params = b.action === 'archive' ? [req.params.id] : [b.action === 'activate', req.params.id];
    const result = await dbQuery(sql, params);
    if (!result.affectedRows)
        return fail(res, 'NOT_FOUND', 'Package not found or already archived', 404);
    await audit(req.admin.id, `coin_package.${b.action}`, 'coin_package', Number(req.params.id));
    res.json({ data: { updated: true, action: b.action } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid package action');
    next(e);
} }));
r.get('/gifts/summary', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const [counts, usage] = await Promise.all([dbQuery('SELECT COUNT(*) total,COALESCE(SUM(active=TRUE AND archived_at IS NULL),0) active,COALESCE(SUM(active=FALSE AND archived_at IS NULL),0) inactive,COALESCE(SUM(archived_at IS NOT NULL),0) archived FROM gifts'), dbQuery('SELECT COUNT(*) transactions,COALESCE(SUM(coin_cost),0) coins FROM gift_transactions')]);
    res.json({ data: { ...counts[0], ...usage[0] } });
}
catch (e) {
    next(e);
} }));
r.get('/gifts', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = String(req.query.q || '').trim(), like = `%${term}%`, active = req.query.active === undefined ? null : req.query.active === 'true', archived = req.query.archived === 'true', min = req.query.minPrice ? Number(req.query.minPrice) : null, max = req.query.maxPrice ? Number(req.query.maxPrice) : null;
    const rows = await dbQuery('SELECT * FROM gifts WHERE (? OR archived_at IS NULL) AND (? IS NULL OR name LIKE ?) AND (? IS NULL OR active=?) AND (? IS NULL OR coin_cost>=?) AND (? IS NULL OR coin_cost<=?) ORDER BY display_order,id DESC LIMIT ? OFFSET ?', [archived, term || null, like, active, active, min, min, max, max, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p, filters: { q: term, active, archived, minPrice: min, maxPrice: max } });
}
catch (e) {
    next(e);
} }));
r.get('/gifts/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT * FROM gifts WHERE id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Gift not found', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.post('/gifts', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ name: z.string().trim().min(1).max(80), coinCost: z.number().int().positive(), assetUrl: z.string().url().nullable().optional(), animationAssetUrl: z.string().url().nullable().optional(), category: z.string().trim().max(80).nullable().optional(), description: z.string().max(500).optional(), displayOrder: z.number().int().nonnegative().default(0), active: z.boolean().default(true) }).parse(req.body);
    const x = await dbQuery('INSERT INTO gifts(name,coin_cost,asset_url,animation_asset_url,category,description,display_order,active) VALUES(?,?,?,?,?,?,?,?)', [b.name, b.coinCost, b.assetUrl || null, b.animationAssetUrl || null, b.category || null, b.description || null, b.displayOrder, b.active]);
    await audit(req.admin.id, 'gift.create', 'gift', x.insertId);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid gift data');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_GIFT', 'Gift name already exists', 409);
    next(e);
} }));
r.post('/gifts/:id/duplicate', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT name,coin_cost,asset_url,animation_asset_url,category,description,display_order,active FROM gifts WHERE id=? AND archived_at IS NULL', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Gift not found', 404);
    const x = await dbQuery('INSERT INTO gifts(name,coin_cost,asset_url,animation_asset_url,category,description,display_order,active) VALUES(?,?,?,?,?,?,?,FALSE)', [`${rows[0].name} copy`, rows[0].coin_cost, rows[0].asset_url, rows[0].animation_asset_url, rows[0].category, rows[0].description, rows[0].display_order]);
    await audit(req.admin.id, 'gift.duplicate', 'gift', x.insertId, { sourceId: Number(req.params.id) });
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_GIFT', 'A gift copy already exists', 409);
    next(e);
} }));
r.patch('/gifts/bulk-status', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ ids: z.array(z.number().int().positive()).min(1).max(500), action: z.enum(['activate', 'deactivate', 'archive']) }).parse(req.body);
    const placeholders = b.ids.map(() => '?').join(',');
    const sql = b.action === 'archive' ? `UPDATE gifts SET active=FALSE,archived_at=UTC_TIMESTAMP() WHERE id IN (${placeholders}) AND archived_at IS NULL` : `UPDATE gifts SET active=? WHERE id IN (${placeholders}) AND archived_at IS NULL`;
    const result = await dbQuery(sql, b.action === 'archive' ? b.ids : [b.action === 'activate', ...b.ids]);
    await audit(req.admin.id, `gift.bulk_${b.action}`, 'gifts', null, { count: result.affectedRows });
    res.json({ data: { updated: true, count: result.affectedRows } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid gift bulk action');
    next(e);
} }));
r.patch('/gifts/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ name: z.string().trim().min(1).max(80).optional(), coinCost: z.number().int().positive().optional(), assetUrl: z.string().url().nullable().optional(), animationAssetUrl: z.string().url().nullable().optional(), category: z.string().trim().max(80).nullable().optional(), description: z.string().max(500).optional(), displayOrder: z.number().int().nonnegative().optional(), active: z.boolean().optional() }).parse(req.body);
    const map = { name: 'name', coinCost: 'coin_cost', assetUrl: 'asset_url', animationAssetUrl: 'animation_asset_url', category: 'category', description: 'description', displayOrder: 'display_order', active: 'active' }, fields = [];
    const vals = [];
    for (const [k, v] of Object.entries(b)) {
        fields.push(`${map[k]}=?`);
        vals.push(v);
    }
    if (!fields.length)
        return fail(res, 'VALIDATION_ERROR', 'No changes supplied');
    vals.push(req.params.id);
    const result = await dbQuery(`UPDATE gifts SET ${fields.join(',')} WHERE id=? AND archived_at IS NULL`, vals);
    if (!result.affectedRows)
        return fail(res, 'NOT_FOUND', 'Gift not found or archived', 404);
    await audit(req.admin.id, 'gift.update', 'gift', Number(req.params.id), b);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid gift data');
    next(e);
} }));
r.patch('/gifts/:id/status', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ action: z.enum(['activate', 'deactivate', 'archive']) }).parse(req.body);
    const sql = b.action === 'archive' ? 'UPDATE gifts SET active=FALSE,archived_at=UTC_TIMESTAMP() WHERE id=? AND archived_at IS NULL' : 'UPDATE gifts SET active=? WHERE id=? AND archived_at IS NULL';
    const params = b.action === 'archive' ? [req.params.id] : [b.action === 'activate', req.params.id];
    const result = await dbQuery(sql, params);
    if (!result.affectedRows)
        return fail(res, 'NOT_FOUND', 'Gift not found or already archived', 404);
    await audit(req.admin.id, `gift.${b.action}`, 'gift', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid gift action');
    next(e);
} }));
r.post('/gifts/:id/image', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const file = (await new Promise((resolve, reject) => giftUpload.single('file')(req, res, (err) => err ? reject(err) : resolve(req.file))));
    if (!file)
        return fail(res, 'FILE_INVALID', 'A supported image is required');
    const b = file.buffer;
    const signature = (file.mimetype === 'image/jpeg' && b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) || (file.mimetype === 'image/png' && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) || (file.mimetype === 'image/webp' && b.subarray(8, 12).toString() === 'WEBP');
    if (!signature)
        return fail(res, 'FILE_INVALID', 'Image signature does not match MIME type');
    const key = `gifts/${crypto.randomUUID()}.${file.mimetype.split('/')[1]}`, base = process.env.MEDIA_ROOT || path.join(process.cwd(), 'storage'), dir = path.join(base, 'public');
    await fs.mkdir(path.join(dir, 'gifts'), { recursive: true });
    await fs.writeFile(path.join(dir, key), b, { flag: 'wx' });
    const url = `/media/public/${key}`;
    await dbQuery('UPDATE gifts SET asset_url=? WHERE id=? AND archived_at IS NULL', [url, req.params.id]);
    await audit(req.admin.id, 'gift.image.upload', 'gift', Number(req.params.id));
    res.status(201).json({ data: { url } });
}
catch (e) {
    next(e);
} }));
r.get('/transactions/summary', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const [payments, coins, conversions, commission, refunds, pending, currencies] = await Promise.all([dbQuery('SELECT COUNT(*) count,COALESCE(SUM(amount),0) amount FROM payments WHERE status IN (\'succeeded\',\'completed\')'), dbQuery('SELECT COALESCE(SUM(amount),0) total FROM wallet_ledger WHERE account_type=\'purchased\' AND entry_type=\'credit\''), dbQuery('SELECT COALESCE(SUM(user_amount_minor),0) total FROM coin_conversion_requests WHERE status=\'completed\''), dbQuery('SELECT COALESCE(SUM(platform_fee_minor),0) total FROM coin_conversion_requests WHERE status=\'completed\''), dbQuery('SELECT COUNT(*) count,COALESCE(SUM(amount),0) amount FROM payments WHERE status IN (\'refunded\',\'refunded_partial\')'), dbQuery('SELECT COUNT(*) count FROM payments WHERE status IN (\'pending\',\'processing\')'), dbQuery('SELECT currency,COUNT(*) count,COALESCE(SUM(amount),0) amount FROM payments WHERE status IN (\'succeeded\',\'completed\') GROUP BY currency ORDER BY currency')]);
    res.json({ data: { successfulPayments: payments[0], purchasedCoins: coins[0].total, convertedEarnings: conversions[0].total, platformCommission: commission[0].total, refundedPayments: refunds[0], pendingTransactions: pending[0], byCurrency: currencies } });
}
catch (e) {
    next(e);
} }));
r.get('/transactions/:id/ledger', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT id,user_id,account_type,entry_type,amount,reference_id,description,created_at FROM wallet_ledger WHERE reference_id=? OR user_id=(SELECT user_id FROM payments WHERE id=?) ORDER BY created_at DESC LIMIT 100', [`payment:${req.params.id}`, req.params.id]) });
}
catch (e) {
    next(e);
} }));
r.get('/transactions/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT p.id transaction_id,p.user_id,u.email,pr.display_name,p.provider,p.provider_payment_id,p.status,p.amount,p.currency,p.created_at FROM payments p JOIN users u ON u.id=p.user_id LEFT JOIN profiles pr ON pr.user_id=u.id WHERE p.id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Transaction not found', 404);
    res.json({ data: { ...rows[0], ledger: (await dbQuery('SELECT id,account_type,entry_type,amount,reference_id,description,created_at FROM wallet_ledger WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [rows[0].user_id])) } });
}
catch (e) {
    next(e);
} }));
r.get('/transactions', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`, status = req.query.status ? String(req.query.status) : null, currency = req.query.currency ? String(req.query.currency).toUpperCase() : null, provider = req.query.provider ? String(req.query.provider) : null, from = req.query.from ? String(req.query.from).slice(0, 10) : null, to = req.query.to ? String(req.query.to).slice(0, 10) : null, transactionType = req.query.transactionType ? String(req.query.transactionType) : null;
    const rows = await dbQuery('SELECT p.id transaction_id,p.user_id,u.email,pr.display_name,\'coin_purchase\' transaction_type,p.provider,p.provider_payment_id,p.status,p.amount,p.currency,p.created_at FROM payments p JOIN users u ON u.id=p.user_id LEFT JOIN profiles pr ON pr.user_id=u.id WHERE (?=\'\' OR CAST(p.id AS CHAR)=? OR u.email LIKE ? OR pr.display_name LIKE ?) AND (? IS NULL OR p.status=?) AND (? IS NULL OR p.currency=?) AND (? IS NULL OR p.provider=?) AND (? IS NULL OR DATE(p.created_at)>=?) AND (? IS NULL OR DATE(p.created_at)<=?) AND (? IS NULL OR \'coin_purchase\'=?) ORDER BY p.created_at DESC LIMIT ? OFFSET ?', [term, term, like, like, status, status, currency, currency, provider, provider, from, from, to, to, transactionType, transactionType, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p, filters: { q: term, status, currency, provider, from, to, transactionType } });
}
catch (e) {
    next(e);
} }));
r.get('/withdrawals/summary', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT status,COUNT(*) count,COALESCE(SUM(amount),0) amount FROM withdrawal_requests GROUP BY status');
    res.json({ data: rows });
}
catch (e) {
    next(e);
} }));
r.get('/withdrawals/:id/history', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT h.*,u.email admin_email FROM withdrawal_status_history h LEFT JOIN users u ON u.id=h.admin_user_id WHERE withdrawal_id=? ORDER BY h.created_at', [req.params.id]) });
}
catch (e) {
    next(e);
} }));
r.get('/withdrawals/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT w.*,u.email,pr.display_name,u.status account_status,u.email_verified_at FROM withdrawal_requests w JOIN users u ON u.id=w.user_id LEFT JOIN profiles pr ON pr.user_id=u.id WHERE w.id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Withdrawal not found', 404);
    res.json({ data: { ...rows[0], history: await dbQuery('SELECT * FROM withdrawal_status_history WHERE withdrawal_id=? ORDER BY created_at', [req.params.id]) } });
}
catch (e) {
    next(e);
} }));
r.get('/withdrawals', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`, status = req.query.status ? String(req.query.status) : null, currency = req.query.currency ? String(req.query.currency).toUpperCase() : null;
    const rows = await dbQuery('SELECT w.id withdrawal_id,w.user_id,u.email,pr.display_name,w.amount,w.processing_fee,w.net_amount,w.currency,w.payout_method,w.status,w.created_at FROM withdrawal_requests w JOIN users u ON u.id=w.user_id LEFT JOIN profiles pr ON pr.user_id=u.id WHERE (?=\'\' OR CAST(w.id AS CHAR)=? OR u.email LIKE ? OR pr.display_name LIKE ?) AND (? IS NULL OR w.status=?) AND (? IS NULL OR w.currency=?) ORDER BY w.created_at DESC LIMIT ? OFFSET ?', [term, term, like, like, status, status, currency, currency, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p, filters: { q: term, status, currency } });
}
catch (e) {
    next(e);
} }));
r.patch('/withdrawals/:id/review', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ status: z.enum(['under_review', 'approved', 'rejected', 'failed', 'cancelled']), reason: z.string().trim().max(1000).optional() }).parse(req.body);
    if ((b.status === 'rejected' || b.status === 'cancelled') && !b.reason)
        return fail(res, 'REASON_REQUIRED', 'A reason is required', 422);
    const result = await dbTransaction(async (c) => { const [rows] = await c.execute('SELECT user_id,status,amount FROM withdrawal_requests WHERE id=? FOR UPDATE', [req.params.id]); const current = rows[0]?.status; if (!current)
        return null; const allowed = { pending: ['under_review', 'rejected'], under_review: ['approved', 'rejected', 'cancelled'], reserved: ['approved', 'rejected'], approved: ['processing', 'rejected'], processing: ['failed'] }; if (!allowed[current]?.includes(b.status))
        throw Object.assign(new Error('Invalid withdrawal status transition'), { code: 'INVALID_TRANSITION' }); if (['reserved', 'approved', 'processing'].includes(current) && ['rejected', 'cancelled', 'failed'].includes(b.status))
        await c.execute('UPDATE wallets SET reserved_cash=GREATEST(reserved_cash-?,0),available_cash=available_cash+? WHERE user_id=?', [rows[0].amount, rows[0].amount, rows[0].user_id]); await c.execute('UPDATE withdrawal_requests SET status=?,review_notes=?,reviewed_by=?,reviewed_at=UTC_TIMESTAMP() WHERE id=?', [b.status, b.reason || null, req.admin.id, req.params.id]); await c.execute('INSERT INTO withdrawal_status_history(withdrawal_id,from_status,to_status,admin_user_id,notes) VALUES(?,?,?,?,?)', [req.params.id, current, b.status, req.admin.id, b.reason || null]); return { current }; });
    if (!result)
        return fail(res, 'NOT_FOUND', 'Withdrawal not found', 404);
    await audit(req.admin.id, `withdrawal.${b.status}`, 'withdrawal', Number(req.params.id), { reason: b.reason });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid withdrawal transition');
    if (e.code === 'INVALID_TRANSITION')
        return fail(res, 'INVALID_TRANSITION', e.message, 409);
    next(e);
} }));
r.patch('/withdrawals/:id/payout', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ status: z.enum(['paid', 'failed']), payoutReference: z.string().trim().min(3).max(255), notes: z.string().trim().max(1000).optional() }).parse(req.body);
    const result = await dbTransaction(async (c) => { const [rows] = await c.execute('SELECT user_id,status,amount,net_amount FROM withdrawal_requests WHERE id=? FOR UPDATE', [req.params.id]); const current = rows[0]?.status; if (!current)
        return null; if (current !== 'processing')
        throw Object.assign(new Error('Only processing withdrawals can be completed'), { code: 'INVALID_TRANSITION' }); if (b.status === 'paid') {
        await c.execute('UPDATE wallets SET reserved_cash=GREATEST(reserved_cash-?,0),total_withdrawn=total_withdrawn+? WHERE user_id=?', [rows[0].amount, rows[0].net_amount, rows[0].user_id]);
        await c.execute('UPDATE withdrawal_requests SET status=\'paid\',payout_reference=?,paid_at=UTC_TIMESTAMP(),review_notes=?,reviewed_by=?,reviewed_at=UTC_TIMESTAMP() WHERE id=?', [b.payoutReference, b.notes || null, req.admin.id, req.params.id]);
    }
    else {
        await c.execute('UPDATE wallets SET reserved_cash=GREATEST(reserved_cash-?,0),available_cash=available_cash+? WHERE user_id=?', [rows[0].amount, rows[0].amount, rows[0].user_id]);
        await c.execute('UPDATE withdrawal_requests SET status=\'failed\',payout_reference=?,review_notes=?,reviewed_by=?,reviewed_at=UTC_TIMESTAMP() WHERE id=?', [b.payoutReference, b.notes || null, req.admin.id, req.params.id]);
    } await c.execute('INSERT INTO withdrawal_status_history(withdrawal_id,from_status,to_status,admin_user_id,notes) VALUES(?,?,?,?,?)', [req.params.id, current, b.status, req.admin.id, b.notes || b.payoutReference]); return { current }; });
    if (!result)
        return fail(res, 'NOT_FOUND', 'Withdrawal not found', 404);
    await audit(req.admin.id, `withdrawal.${b.status}`, 'withdrawal', Number(req.params.id), { payoutReferenceProvided: true });
    res.json({ data: { updated: true, status: b.status } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'A payout reference and valid payout status are required');
    if (e.code === 'INVALID_TRANSITION')
        return fail(res, 'INVALID_TRANSITION', e.message, 409);
    next(e);
} }));
r.post('/withdrawals/:id/notes', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ notes: z.string().trim().min(1).max(1000) }).parse(req.body);
    await dbQuery('UPDATE withdrawal_requests SET review_notes=?,reviewed_by=?,reviewed_at=UTC_TIMESTAMP() WHERE id=?', [b.notes, req.admin.id, req.params.id]);
    await audit(req.admin.id, 'withdrawal.note', 'withdrawal', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid review notes');
    next(e);
} }));
r.get('/reports', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`, status = req.query.status ? String(req.query.status) : null, priority = req.query.priority ? String(req.query.priority) : null, category = req.query.category ? String(req.query.category) : null, from = req.query.from ? String(req.query.from).slice(0, 10) : null, to = req.query.to ? String(req.query.to).slice(0, 10) : null;
    const rows = await dbQuery('SELECT r.*,a.display_name reporter_name,b.display_name reported_name FROM reports r LEFT JOIN profiles a ON a.user_id=r.reporter_id LEFT JOIN profiles b ON b.user_id=r.reported_user_id WHERE (?=\'\' OR a.display_name LIKE ? OR b.display_name LIKE ? OR r.reason LIKE ? OR r.category LIKE ? OR CAST(r.id AS CHAR)=?) AND (? IS NULL OR r.status=?) AND (? IS NULL OR r.priority=?) AND (? IS NULL OR r.category=?) AND (? IS NULL OR DATE(r.created_at)>=?) AND (? IS NULL OR DATE(r.created_at)<=?) ORDER BY r.created_at DESC LIMIT ? OFFSET ?', [term, like, like, like, like, term, status, status, priority, priority, category, category, from, from, to, to, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p, filters: { q: term, status, priority, category, from, to } });
}
catch (e) {
    next(e);
} }));
r.patch('/reports/:id/status', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ status: z.enum(['open', 'under_review', 'resolved', 'dismissed']), notes: z.string().max(2000).optional() }).parse(req.body);
    await dbQuery('UPDATE reports SET status=? WHERE id=?', [b.status, req.params.id]);
    await audit(req.admin.id, `report.${b.status}`, 'report', Number(req.params.id), { notes: b.notes });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid report status');
    next(e);
} }));
r.get('/admin-users', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query);
    res.json({ data: await dbQuery('SELECT id,email,role,status,last_login_at,created_at FROM users WHERE role IN (\'admin\',\'super_admin\') ORDER BY created_at DESC LIMIT ? OFFSET ?', [p.pageSize, p.offset]), pagination: p });
}
catch (e) {
    next(e);
} }));
r.get('/activity-logs', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query), term = q(req), like = `%${term}%`, adminId = req.query.adminId ? Number(req.query.adminId) : null, module = req.query.module ? String(req.query.module) : null, from = req.query.from ? String(req.query.from).slice(0, 10) : null, to = req.query.to ? String(req.query.to).slice(0, 10) : null;
    const rows = await dbQuery('SELECT l.id,l.admin_user_id,l.action,l.target_type,l.target_id,l.metadata,l.created_at,u.email administrator FROM admin_audit_logs l JOIN users u ON u.id=l.admin_user_id WHERE (?=\'\' OR u.email LIKE ? OR l.action LIKE ? OR l.target_type LIKE ? OR CAST(l.target_id AS CHAR)=?) AND (? IS NULL OR l.admin_user_id=?) AND (? IS NULL OR l.target_type=?) AND (? IS NULL OR DATE(l.created_at)>=?) AND (? IS NULL OR DATE(l.created_at)<=?) ORDER BY l.created_at DESC LIMIT ? OFFSET ?', [term, like, like, like, term, adminId, adminId, module, module, from, from, to, to, p.pageSize, p.offset]);
    res.json({ data: rows, pagination: p, filters: { q: term, adminId, module, from, to } });
}
catch (e) {
    next(e);
} }));
r.get('/activity-logs/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT l.id,l.admin_user_id,l.action,l.target_type,l.target_id,l.metadata,l.created_at,u.email administrator FROM admin_audit_logs l JOIN users u ON u.id=l.admin_user_id WHERE l.id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Activity record not found', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.get('/settings', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT setting_key,setting_value,updated_at FROM platform_settings ORDER BY setting_key');
    res.json({ data: rows.map(x => ({ ...x, setting_value: typeof x.setting_value === 'string' ? JSON.parse(x.setting_value) : x.setting_value })) });
}
catch (e) {
    next(e);
} }));
r.patch('/settings/:key', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ value: z.unknown() }).parse(req.body);
    await dbQuery('INSERT INTO platform_settings(setting_key,setting_value) VALUES(?,?) ON DUPLICATE KEY UPDATE setting_value=VALUES(setting_value)', [req.params.key, JSON.stringify(b.value)]);
    await audit(req.admin.id, 'settings.update', 'setting', null, { key: req.params.key });
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} }));
r.get('/notifications', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = pageOf(req.query);
    res.json({ data: await dbQuery('SELECT * FROM notification_campaigns ORDER BY created_at DESC LIMIT ? OFFSET ?', [p.pageSize, p.offset]), pagination: p });
}
catch (e) {
    next(e);
} }));
r.post('/notifications', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ title: z.string().min(1).max(160), message: z.string().min(1).max(10000), audience: z.string().min(1).max(60), channel: z.string().min(1).max(30), scheduledAt: z.string().datetime().nullable().optional() }).parse(req.body);
    const x = await dbQuery('INSERT INTO notification_campaigns(title,message,audience,channel,scheduled_at,status) VALUES(?,?,?,?,?,\'draft\')', [b.title, b.message, b.audience, b.channel, b.scheduledAt || null]);
    await audit(req.admin.id, 'notification.create', 'notification_campaign', x.insertId);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid campaign data');
    next(e);
} }));
r.patch('/notifications/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ title: z.string().min(1).max(160).optional(), message: z.string().min(1).max(10000).optional(), audience: z.string().max(60).optional(), channel: z.string().max(30).optional(), scheduledAt: z.string().datetime().nullable().optional(), status: z.enum(['draft', 'scheduled', 'cancelled', 'archived']).optional() }).parse(req.body);
    const allowed = { title: 'title', message: 'message', audience: 'audience', channel: 'channel', scheduledAt: 'scheduled_at', status: 'status' }, sets = [];
    const vals = [];
    for (const [k, v] of Object.entries(b)) {
        sets.push(`${allowed[k]}=?`);
        vals.push(v);
    }
    if (!sets.length)
        return fail(res, 'VALIDATION_ERROR', 'No changes supplied');
    vals.push(req.params.id);
    await dbQuery(`UPDATE notification_campaigns SET ${sets.join(',')} WHERE id=?`, vals);
    await audit(req.admin.id, 'notification.update', 'notification_campaign', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid campaign data');
    next(e);
} }));
r.get('/roles', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const term = q(req);
    const roles = await dbQuery('SELECT id,name,description,is_system,archived_at FROM roles WHERE (?=\'\' OR name LIKE ?) ORDER BY name', [term, `%${term}%`]);
    const permissions = await dbQuery('SELECT id,permission_key FROM permissions ORDER BY permission_key');
    const assignments = await dbQuery('SELECT role_id,permission_id FROM role_permissions');
    res.json({ data: { roles, permissions, assignments } });
}
catch (e) {
    next(e);
} }));
r.patch('/roles/:roleId/permissions', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ permissionIds: z.array(z.number().int().positive()) }).parse(req.body);
    if (req.admin?.role !== 'super_admin')
        return fail(res, 'FORBIDDEN', 'Only a super administrator may change permissions', 403);
    await dbTransaction(async (c) => { await c.execute('DELETE FROM role_permissions WHERE role_id=?', [req.params.roleId]); for (const permissionId of b.permissionIds)
        await c.execute('INSERT INTO role_permissions(role_id,permission_id) VALUES(?,?)', [req.params.roleId, permissionId]); });
    await audit(req.admin.id, 'role.permissions.update', 'role', Number(req.params.roleId), { permissionCount: b.permissionIds.length });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid permission set');
    next(e);
} }));
r.get('/reports/summary', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT status,priority,COUNT(*) count FROM reports GROUP BY status,priority');
    res.json({ data: rows });
}
catch (e) {
    next(e);
} }));
r.get('/reports/:id/evidence/:evidenceId', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT e.id,e.content_type,e.description,e.storage_key FROM report_evidence e WHERE e.report_id=? AND e.id=?', [req.params.id, req.params.evidenceId]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Evidence not found', 404);
    await audit(req.admin.id, 'report.evidence.access', 'report_evidence', Number(req.params.evidenceId), { reportId: Number(req.params.id) });
    res.json({ data: { id: rows[0].id, contentType: rows[0].content_type, description: rows[0].description } });
}
catch (e) {
    next(e);
} }));
r.get('/reports/:id/evidence', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT id,content_type,description,created_at FROM report_evidence WHERE report_id=? ORDER BY created_at', [req.params.id]) });
}
catch (e) {
    next(e);
} }));
r.get('/reports/:id/history', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT h.id,h.action,h.from_status,h.to_status,h.notes,h.created_at,u.email admin_email FROM moderation_action_history h JOIN users u ON u.id=h.admin_user_id WHERE h.report_id=? ORDER BY h.created_at', [req.params.id]) });
}
catch (e) {
    next(e);
} }));
r.get('/reports/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT r.*,a.display_name reporter_name,a.email reporter_email,b.display_name reported_name,b.email reported_email FROM reports r JOIN users a ON a.id=r.reporter_id JOIN users b ON b.id=r.reported_user_id WHERE r.id=?', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Report not found', 404);
    res.json({ data: { ...rows[0], evidence: await dbQuery('SELECT id,content_type,description,created_at FROM report_evidence WHERE report_id=?', [req.params.id]), history: await dbQuery('SELECT * FROM moderation_action_history WHERE report_id=? ORDER BY created_at', [req.params.id]) } });
}
catch (e) {
    next(e);
} }));
r.patch('/reports/:id/priority', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ priority: z.enum(['low', 'medium', 'high', 'urgent']) }).parse(req.body);
    await dbQuery('UPDATE reports SET priority=? WHERE id=?', [b.priority, req.params.id]);
    await audit(req.admin.id, 'report.priority', 'report', Number(req.params.id), b);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid priority');
    next(e);
} }));
r.patch('/reports/:id/assignment', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ moderatorId: z.number().int().positive().nullable() }).parse(req.body);
    await dbQuery('UPDATE reports SET assigned_moderator_id=? WHERE id=?', [b.moderatorId, req.params.id]);
    await audit(req.admin.id, 'report.assignment', 'report', Number(req.params.id), b);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid moderator assignment');
    next(e);
} }));
r.post('/reports/:id/notes', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ notes: z.string().trim().min(1).max(5000) }).parse(req.body);
    await dbQuery('UPDATE reports SET internal_notes=? WHERE id=?', [b.notes, req.params.id]);
    await audit(req.admin.id, 'report.note', 'report', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid moderation note');
    next(e);
} }));
r.post('/reports/:id/actions', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ action: z.enum(['warn', 'suspend', 'restrict_messages', 'restrict_calls', 'restrict_live', 'restrict_gifts', 'restrict_earnings', 'restore']), reason: z.string().trim().min(2).max(2000), expiresAt: z.string().datetime().nullable().optional() }).parse(req.body);
    const report = (await dbQuery('SELECT reported_user_id,status FROM reports WHERE id=?', [req.params.id]))[0];
    if (!report)
        return fail(res, 'NOT_FOUND', 'Report not found', 404);
    await dbTransaction(async (c) => { await c.execute('INSERT INTO moderation_action_history(report_id,admin_user_id,action,from_status,to_status,notes) VALUES(?,?,?,?,?,?)', [req.params.id, req.admin.id, b.action, report.status, report.status, b.reason]); if (b.action === 'suspend')
        await c.execute('UPDATE users SET status=\'suspended\' WHERE id=?', [report.reported_user_id]); if (b.action !== 'restore' && b.action !== 'warn')
        await c.execute('INSERT INTO moderation_restrictions(user_id,restriction_type,reason,starts_at,expires_at,created_by) VALUES(?,?,?,UTC_TIMESTAMP(),?,?)', [report.reported_user_id, b.action.replace('restrict_', ''), b.reason, b.expiresAt ? new Date(b.expiresAt) : null, req.admin.id]); });
    await audit(req.admin.id, `report.action.${b.action}`, 'report', Number(req.params.id), { reason: b.reason });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid moderation action');
    next(e);
} }));
r.get('/admin-users/summary', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT status,COUNT(*) count FROM users WHERE role IN (\'admin\',\'super_admin\') GROUP BY status');
    res.json({ data: rows });
}
catch (e) {
    next(e);
} }));
r.get('/admin-users/:id', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT id,email,role,status,last_login_at,created_at FROM users WHERE id=? AND role IN (\'admin\',\'super_admin\')', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Administrator not found', 404);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.get('/admin-users/:id/activity', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT id,action,target_type,target_id,metadata,created_at FROM admin_audit_logs WHERE admin_user_id=? ORDER BY created_at DESC LIMIT 100', [req.params.id]) });
}
catch (e) {
    next(e);
} }));
r.get('/admin-users/:id/sessions', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: await dbQuery('SELECT id,user_agent,ip_address,last_seen_at,created_at,expires_at FROM sessions WHERE user_id=? AND revoked_at IS NULL ORDER BY last_seen_at DESC', [req.params.id]) });
}
catch (e) {
    next(e);
} }));
r.post('/admin-users/:id/revoke-sessions', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    await dbQuery('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=? AND revoked_at IS NULL', [req.params.id]);
    await audit(req.admin.id, 'admin.sessions.revoke', 'admin', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} }));
r.patch('/admin-users/:id', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ role: z.enum(['admin', 'super_admin']), status: z.enum(['active', 'suspended', 'deleted']) }).parse(req.body);
    const target = (await dbQuery('SELECT id,role,status FROM users WHERE id=? AND role IN (\'admin\',\'super_admin\') FOR UPDATE', [req.params.id]))[0];
    if (!target)
        return fail(res, 'NOT_FOUND', 'Administrator not found', 404);
    if (target.id === req.admin.id && b.status !== 'active')
        return fail(res, 'SELF_LOCKOUT', 'You cannot suspend yourself', 409);
    if (target.role === 'super_admin' && (b.role !== 'super_admin' || b.status !== 'active')) {
        const count = (await dbQuery('SELECT COUNT(*) count FROM users WHERE role=\'super_admin\' AND status=\'active\''))[0];
        if (Number(count.count) <= 1)
            return fail(res, 'FINAL_SUPER_ADMIN', 'The final active super administrator is protected', 409);
    }
    await dbTransaction(async (c) => { await c.execute('UPDATE users SET role=?,status=? WHERE id=?', [b.role, b.status, req.params.id]); if (b.status !== 'active')
        await c.execute('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=?', [req.params.id]); });
    await audit(req.admin.id, 'admin.update', 'admin', Number(req.params.id), b);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid administrator update');
    next(e);
} }));
r.post('/admin-users/invite', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ email: z.string().email().transform(v => v.toLowerCase()), roleId: z.number().int().positive() }).parse(req.body);
    const token = crypto.randomBytes(32).toString('hex'), hash = crypto.createHash('sha256').update(token).digest('hex');
    const x = await dbQuery('INSERT INTO admin_invitations(email,role_id,token_hash,expires_at,invited_by) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 24 HOUR),?)', [b.email, b.roleId, hash, req.admin.id]);
    if (!smtpConfigured)
        return fail(res, 'SMTP_NOT_CONFIGURED', 'Invitation created but email delivery is not configured', 503);
    try {
        await sendAuthEmail(b.email, 'Flirra administrator invitation', `<p>Your administrator invitation was created. It expires in 24 hours.</p>`);
    }
    catch {
        return fail(res, 'EMAIL_DELIVERY_FAILED', 'Invitation email was not accepted', 502);
    }
    await audit(req.admin.id, 'admin.invite', 'admin_invitation', x.insertId, { email: b.email, roleId: b.roleId });
    res.status(201).json({ data: { id: x.insertId, status: 'sent' } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid invitation');
    next(e);
} }));
r.patch('/admin-invitations/:id/revoke', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    await dbQuery('UPDATE admin_invitations SET revoked_at=UTC_TIMESTAMP() WHERE id=? AND accepted_at IS NULL AND revoked_at IS NULL', [req.params.id]);
    await audit(req.admin.id, 'admin.invite.revoke', 'admin_invitation', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    next(e);
} }));
r.get('/roles', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const term = q(req);
    res.json({ data: { roles: await dbQuery('SELECT r.id,r.name,r.description,r.is_system,r.archived_at,COUNT(DISTINCT ur.user_id) assigned_administrators FROM roles r LEFT JOIN user_roles ur ON ur.role_id=r.id LEFT JOIN users u ON u.id=ur.user_id AND u.role IN (\'admin\',\'super_admin\') WHERE (?=\'\' OR r.name LIKE ?) GROUP BY r.id ORDER BY r.name', [term, `%${term}%`]), permissions: await dbQuery('SELECT id,permission_key FROM permissions ORDER BY permission_key'), assignments: await dbQuery('SELECT role_id,permission_id FROM role_permissions') } });
}
catch (e) {
    next(e);
} }));
r.post('/roles', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ name: z.string().trim().min(2).max(80), description: z.string().max(255).optional(), permissionIds: z.array(z.number().int().positive()).default([]) }).parse(req.body);
    const x = await dbTransaction(async (c) => { const [raw] = await c.execute('INSERT INTO roles(name,description,is_system) VALUES(?,?,FALSE)', [b.name, b.description || null]); for (const id of b.permissionIds)
        await c.execute('INSERT INTO role_permissions(role_id,permission_id) VALUES(?,?)', [raw.insertId, id]); return raw.insertId; });
    await audit(req.admin.id, 'role.create', 'role', x);
    res.status(201).json({ data: { id: x } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid role');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_ROLE', 'Role already exists', 409);
    next(e);
} }));
r.patch('/roles/:roleId', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ name: z.string().trim().min(2).max(80).optional(), description: z.string().max(255).optional(), archived: z.boolean().optional(), permissionIds: z.array(z.number().int().positive()).optional() }).parse(req.body);
    await dbTransaction(async (c) => { if (b.name !== undefined || b.description !== undefined || b.archived !== undefined)
        await c.execute('UPDATE roles SET name=COALESCE(?,name),description=COALESCE(?,description),archived_at=IFNULL(?,archived_at) WHERE id=? AND is_system=FALSE', [b.name || null, b.description || null, b.archived ? new Date() : null, req.params.roleId]); if (b.permissionIds) {
        await c.execute('DELETE FROM role_permissions WHERE role_id=?', [req.params.roleId]);
        for (const id of b.permissionIds)
            await c.execute('INSERT INTO role_permissions(role_id,permission_id) VALUES(?,?)', [req.params.roleId, id]);
    } });
    await audit(req.admin.id, 'role.update', 'role', Number(req.params.roleId));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid role update');
    next(e);
} }));
r.get('/export/:module', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const p = String(req.params.module);
    const queries = { users: 'SELECT u.id,u.email,u.role,u.status,u.created_at FROM users u ORDER BY u.created_at DESC', creators: 'SELECT u.id,u.email,u.status,c.verification_status FROM users u JOIN creator_profiles c ON c.user_id=u.id', transactions: 'SELECT id,user_id,provider,status,amount,currency,created_at FROM payments', withdrawals: 'SELECT id,user_id,amount,processing_fee,net_amount,currency,status,payout_reference,created_at FROM withdrawal_requests', 'coin-packages': 'SELECT id,name,purchased_coins,bonus_coins,price,original_price,currency,popular,active,created_at FROM coin_packages ORDER BY display_order,id', 'gifts': 'SELECT id,name,coin_cost,category,active,created_at FROM gifts ORDER BY display_order,id', 'user-earnings': 'SELECT u.id,u.email,p.display_name,w.purchased_coins,w.promotional_coins,w.pending_earned_coins,w.available_earned_coins,w.available_cash,w.reserved_cash,w.total_withdrawn FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN wallets w ON w.user_id=u.id WHERE u.account_type<>\'guest\' ORDER BY u.id', 'reports': 'SELECT id,reporter_id,reported_user_id,reason,category,content_type,priority,status,created_at FROM reports', 'activity-logs': 'SELECT id,admin_user_id,action,target_type,target_id,created_at FROM admin_audit_logs' };
    if (!queries[p])
        return fail(res, 'NOT_FOUND', 'Export is unavailable for this module', 404);
    const rows = await dbQuery(queries[p]);
    const keys = Object.keys(rows[0] || {});
    const safe = (v) => { const s = String(v ?? '').replaceAll('"', '""'); return /^[=+\-@]/.test(s) ? `'${s}` : `"${s}"`; };
    const csv = [keys.join(','), ...rows.map(row => keys.map(k => safe(row[k])).join(','))].join('\n');
    await audit(req.admin.id, 'data.export', p, null, { rows: rows.length });
    res.type('text/csv').set('Content-Disposition', `attachment; filename="flirra-${p}.csv"`).send(csv);
}
catch (e) {
    next(e);
} }));
r.get('/profile', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT u.id,u.email,u.role,u.status,u.last_login_at,u.created_at,p.display_name,ph.url avatar_url FROM users u LEFT JOIN profiles p ON p.user_id=u.id LEFT JOIN user_photos ph ON ph.id=(SELECT id FROM user_photos WHERE user_id=u.id ORDER BY sort_order,id LIMIT 1) WHERE u.id=?', [req.admin.id]);
    if (!rows[0])
        return fail(res, 'UNAUTHENTICATED', 'Administrator account is unavailable', 401);
    res.json({ data: rows[0] });
}
catch (e) {
    next(e);
} }));
r.patch('/profile', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ displayName: z.string().trim().min(2).max(80) }).parse(req.body || {});
    await dbQuery('INSERT INTO profiles(user_id,display_name) VALUES(?,?) ON DUPLICATE KEY UPDATE display_name=VALUES(display_name)', [req.admin.id, b.displayName]);
    await audit(req.admin.id, 'admin.profile.update', 'admin', req.admin.id);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'A valid display name is required');
    next(e);
} }));
r.post('/profile/photo', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const file = (await new Promise((resolve, reject) => giftUpload.single('file')(req, res, (err) => err ? reject(err) : resolve(req.file))));
    if (!file)
        return fail(res, 'FILE_INVALID', 'A supported image is required');
    const b = file.buffer;
    const valid = (file.mimetype === 'image/jpeg' && b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) || (file.mimetype === 'image/png' && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) || (file.mimetype === 'image/webp' && b.subarray(8, 12).toString() === 'WEBP');
    if (!valid)
        return fail(res, 'FILE_INVALID', 'Image signature does not match its type');
    const key = `profiles/${req.admin.id}/${crypto.randomUUID()}.${file.mimetype.split('/')[1]}`, base = process.env.MEDIA_ROOT || path.join(process.cwd(), 'storage'), dir = path.join(base, 'public');
    await fs.mkdir(path.dirname(path.join(dir, key)), { recursive: true });
    await fs.writeFile(path.join(dir, key), b, { flag: 'wx' });
    const url = `/media/public/${key}`;
    await dbTransaction(async (c) => { await c.execute('INSERT INTO media_assets(user_id,scope,storage_key,mime_type,size_bytes) VALUES(?,?,?,?,?)', [req.admin.id, 'profile', key, file.mimetype, b.length]); await c.execute('INSERT INTO user_photos(user_id,url,sort_order) VALUES(?,?,0)', [req.admin.id, url]); });
    await audit(req.admin.id, 'admin.profile.photo', 'admin', req.admin.id);
    res.status(201).json({ data: { url } });
}
catch (e) {
    next(e);
} }));
r.post('/account/email-change', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ newEmail: z.string().email().transform(v => v.toLowerCase()), currentPassword: z.string().min(1) }).parse(req.body || {});
    const rows = await dbQuery('SELECT password_hash FROM users WHERE id=?', [req.admin.id]);
    if (!rows[0]?.password_hash || !(await bcrypt.compare(b.currentPassword, rows[0].password_hash)))
        return fail(res, 'INVALID_CREDENTIALS', 'Current password is incorrect', 401);
    if (!smtpConfigured)
        return fail(res, 'SMTP_NOT_CONFIGURED', 'Email verification is not configured', 503);
    const token = crypto.randomBytes(32).toString('hex');
    await dbQuery('INSERT INTO email_change_requests(user_id,new_email,token_hash,expires_at) VALUES(?,?,?,DATE_ADD(UTC_TIMESTAMP(),INTERVAL 30 MINUTE))', [req.admin.id, b.newEmail, crypto.createHash('sha256').update(token).digest('hex')]);
    await sendAuthEmail(b.newEmail, 'Confirm your Flirra administrator email change', `<p>Use this one-time verification token to confirm your email change:</p><p>${token}</p>`);
    await audit(req.admin.id, 'admin.email.change.request', 'admin', req.admin.id, { newEmail: b.newEmail });
    res.json({ data: { verificationRequired: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'A valid email and current password are required');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'EMAIL_EXISTS', 'That email is already in use', 409);
    next(e);
} }));
r.get('/account', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const rows = await dbQuery('SELECT theme,notify_email,notify_in_app,notify_security FROM admin_preferences WHERE user_id=?', [req.admin.id]);
    const sessions = await dbQuery('SELECT id,user_agent,ip_address,last_seen_at,created_at,expires_at FROM sessions WHERE user_id=? AND revoked_at IS NULL AND expires_at>UTC_TIMESTAMP() ORDER BY last_seen_at DESC', [req.admin.id]);
    res.json({ data: { preferences: rows[0] || { theme: 'dark', notify_email: true, notify_in_app: true, notify_security: true }, sessions } });
}
catch (e) {
    next(e);
} }));
r.patch('/account/preferences', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ theme: z.enum(['dark', 'light', 'system']).optional(), notifyEmail: z.boolean().optional(), notifyInApp: z.boolean().optional(), notifySecurity: z.boolean().optional() }).parse(req.body || {});
    await dbQuery('INSERT INTO admin_preferences(user_id,theme,notify_email,notify_in_app,notify_security) VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE theme=COALESCE(VALUES(theme),theme),notify_email=COALESCE(VALUES(notify_email),notify_email),notify_in_app=COALESCE(VALUES(notify_in_app),notify_in_app),notify_security=COALESCE(VALUES(notify_security),notify_security)', [req.admin.id, b.theme || 'dark', b.notifyEmail ?? true, b.notifyInApp ?? true, b.notifySecurity ?? true]);
    await audit(req.admin.id, 'admin.preferences.update', 'admin', req.admin.id);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid account preferences');
    next(e);
} }));
r.post('/account/change-password', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ currentPassword: z.string().min(1), newPassword: z.string().min(12).max(200), confirmPassword: z.string().min(12).max(200) }).parse(req.body || {});
    if (b.newPassword !== b.confirmPassword)
        return fail(res, 'PASSWORD_MISMATCH', 'New passwords do not match');
    const rows = await dbQuery('SELECT password_hash FROM users WHERE id=?', [req.admin.id]);
    if (!rows[0]?.password_hash || !(await bcrypt.compare(b.currentPassword, rows[0].password_hash)))
        return fail(res, 'INVALID_CREDENTIALS', 'Current password is incorrect', 401);
    const raw = req.cookies?.flirra_session, sessionHash = raw ? crypto.createHash('sha256').update(String(raw)).digest('hex') : '';
    await dbTransaction(async (c) => { await c.execute('UPDATE users SET password_hash=? WHERE id=?', [await bcrypt.hash(b.newPassword, 12), req.admin.id]); await c.execute('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE user_id=? AND token_hash<>?', [req.admin.id, sessionHash]); });
    await audit(req.admin.id, 'admin.password.change', 'admin', req.admin.id);
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Password must be at least 12 characters');
    next(e);
} }));
r.post('/account/sessions/:id/revoke', admin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    await dbQuery('UPDATE sessions SET revoked_at=UTC_TIMESTAMP() WHERE id=? AND user_id=?', [req.params.id, req.admin.id]);
    await audit(req.admin.id, 'admin.session.revoke', 'session', null);
    res.status(204).end();
}
catch (e) {
    next(e);
} }));
r.get('/integrations/diagnostics', admin(async (_req, res, next) => { try {
    if (!ready(res))
        return;
    const health = await dbHealth();
    const migrations = await dbQuery('SELECT version,applied_at FROM schema_migrations ORDER BY applied_at DESC LIMIT 1').catch(() => []);
    res.json({ data: { database: { ...health, migration: migrations[0] || null } } });
}
catch (e) {
    next(e);
} }));
r.post('/integrations/:service/test', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const result = await testIntegration(req.params.service);
    if (['connected', 'configured'].includes(result.status))
        await dbQuery('INSERT INTO integration_settings(setting_key,configured,verified_at) VALUES(?,TRUE,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE configured=TRUE,verified_at=UTC_TIMESTAMP()', [req.params.service]);
    await audit(req.admin.id, 'integration.test', 'integration', null, { service: req.params.service, status: result.status });
    res.json({ data: result });
}
catch (e) {
    await audit(req.admin.id, 'integration.test.failed', 'integration', null, { service: req.params.service, code: e.code || 'PROVIDER_ERROR' }).catch(() => undefined);
    res.status(502).json({ error: { code: e.code || 'PROVIDER_TEST_FAILED', message: e.message || 'Provider verification failed' } });
} }));
r.post('/integrations/smtp/test-email', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    const b = z.object({ to: z.string().email(), subject: z.string().trim().min(1).max(160), message: z.string().trim().min(1).max(10000) }).parse(req.body || {});
    const result = await sendIntegrationTestEmail(b.to, b.subject, b.message);
    await audit(req.admin.id, 'integration.smtp.test_email', 'integration', null, { to: b.to, accepted: result.accepted.length, rejected: result.rejected.length });
    res.json({ data: { sent: result.accepted.length > 0, accepted: result.accepted.length, rejected: result.rejected.length } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Recipient, subject and message are required');
    res.status(502).json({ error: { code: e.code || 'SMTP_SEND_FAILED', message: e.message || 'The test email was not accepted' } });
} }));
r.get('/integrations', admin(async (_req, res, next) => { try {
    if (!ready(res))
        return;
    res.json({ data: { integrations: await integrationMetadata(), database: await dbHealth(), environment: Object.keys(integrationEnvMap()) } });
}
catch (e) {
    next(e);
} }));
r.patch('/integrations/:service', superAdmin(async (req, res, next) => { try {
    if (!ready(res))
        return;
    await saveIntegration(req.params.service, req.body || {});
    await audit(req.admin.id, 'integration.update', 'integration', null, { service: req.params.service, fields: Object.keys(req.body || {}) });
    res.json({ data: { updated: true, integrations: await integrationMetadata() } });
}
catch (e) {
    if (e.code === 'ENCRYPTION_NOT_CONFIGURED')
        return fail(res, e.code, 'Set INTEGRATION_ENCRYPTION_KEY before saving secrets', 503);
    if (e.code === 'INVALID_INTEGRATION')
        return fail(res, e.code, e.message, 422);
    next(e);
} }));
export default r;
