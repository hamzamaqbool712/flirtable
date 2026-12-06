import express from 'express';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import bcrypt from 'bcryptjs';
import { dbHealth, dbQuery, dbTransaction } from './database/pool.js';
import { dbConfigured, env } from './config/env.js';
import { requireAdmin } from './middleware/auth.js';
import { getSessionUser } from './auth/session.js';
import { requestLog } from './middleware/request-log.js';
import { z } from 'zod';
import { pageOf, listUsers, listCreators, listPackages, listGifts, listReports, listAuditLogs, getSettings } from './database/repositories.js';
import authRouter, { adminAuth } from './routes/auth.js';
import { requireCsrf } from './middleware/csrf.js';
import { verifySmtp } from './integrations/smtp.js';
import accountRouter from './routes/account.js';
import adminRouter from './routes/admin.js';
import safetyRouter from './routes/safety.js';
import socialRouter from './routes/social.js';
import messagingRouter from './routes/messaging.js';
import callsRouter from './routes/calls.js';
import walletRouter from './routes/wallet.js';
import notificationRouter from './routes/notifications.js';
import { stripeWebhook } from './routes/payments.js';
import liveRouter from './routes/live.js';
import marketingRouter from './routes/marketing.js';
const root = process.cwd();
export const app = express();
const runtime = { application: 'Flirra', version: '0.1.0', buildId: process.env.BUILD_ID || 'local-dev', startedAt: new Date().toISOString(), mode: 'production' };
// Hostinger terminates TLS and forwards the client address. This must be enabled
// before express-rate-limit evaluates X-Forwarded-For.
app.set('trust proxy', 1);
app.use((req, res, next) => { if (req.path.startsWith('/api/'))
    res.setHeader('Cache-Control', 'no-store');
else if (/\.(html?|js|css)$/.test(req.path))
    res.setHeader('Cache-Control', 'no-cache, must-revalidate'); next(); });
app.use(helmet({ contentSecurityPolicy: false }));
app.post('/api/payments/webhook', express.raw({ type: 'application/json' }), stripeWebhook);
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser(env.SESSION_SECRET));
app.use(requestLog);
app.use('/api', rateLimit({ windowMs: 60000, limit: 120, standardHeaders: true, legacyHeaders: false }));
app.use(requireCsrf);
app.get('/api/health', async (_req, res) => res.json({ ok: true, database: await dbHealth() }));
app.get('/api/runtime', async (_req, res) => res.json({ ...runtime, database: await dbHealth() }));
app.use('/api/auth', authRouter);
app.use('/api/admin/auth', adminAuth);
app.use('/api/admin', adminRouter);
app.get('/api/auth/integrations', async (_req, res) => res.json({ data: { googleConfigured: Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_CALLBACK_URL), appleConfigured: Boolean(env.APPLE_CLIENT_ID && env.APPLE_TEAM_ID && env.APPLE_KEY_ID && env.APPLE_PRIVATE_KEY && env.APPLE_CALLBACK_URL), smtp: await verifySmtp() } }));
app.use('/api/account', accountRouter);
app.use('/api/reports', safetyRouter);
app.use('/api/users', safetyRouter);
app.use('/api', socialRouter);
app.use('/api', messagingRouter);
app.use('/api/calls', callsRouter);
app.use('/api', walletRouter);
app.use('/api', notificationRouter);
app.use('/api', liveRouter);
app.use('/api', marketingRouter);
app.post('/api/admin/invitations/accept', async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Database is not configured' } });
    const b = z.object({ token: z.string().min(40), password: z.string().min(12).max(200), displayName: z.string().min(2).max(80) }).parse(req.body || {});
    const crypto = (await import('node:crypto')).default;
    const hash = crypto.createHash('sha256').update(b.token).digest('hex');
    const rows = await dbQuery('SELECT id,email,role_id FROM admin_invitations WHERE token_hash=? AND expires_at>UTC_TIMESTAMP() AND accepted_at IS NULL AND revoked_at IS NULL LIMIT 1', [hash]);
    if (!rows[0])
        return res.status(400).json({ error: { code: 'INVITATION_INVALID', message: 'Invitation is invalid or expired' } });
    const roles = await dbQuery('SELECT name FROM roles WHERE id=?', [rows[0].role_id]);
    if (!roles[0])
        return res.status(400).json({ error: { code: 'ROLE_INVALID', message: 'Invitation role is unavailable' } });
    const passwordHash = await bcrypt.hash(b.password, 12);
    const id = await dbTransaction(async (c) => { const [raw] = await c.execute('INSERT INTO users(email,password_hash,role,account_type,status,email_verified_at) VALUES(?,?,?,\'email\',\'active\',UTC_TIMESTAMP())', [rows[0].email, passwordHash, roles[0].name === 'Super Admin' ? 'super_admin' : 'admin']); await c.execute('INSERT INTO profiles(user_id,display_name) VALUES(?,?)', [raw.insertId, b.displayName]); await c.execute('UPDATE admin_invitations SET accepted_at=UTC_TIMESTAMP() WHERE id=?', [rows[0].id]); return raw.insertId; });
    res.status(201).json({ data: { id, email: rows[0].email } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'Invalid invitation acceptance' } });
    if (e.code === 'ER_DUP_ENTRY')
        return res.status(409).json({ error: { code: 'EMAIL_EXISTS', message: 'Email already registered' } });
    next(e);
} });
const registerSchema = z.object({ email: z.string().trim().email().max(320), password: z.string().min(12).max(200), displayName: z.string().trim().min(2).max(80).optional(), isAdultVerified: z.boolean().default(false) });
app.post('/api/auth/register', async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Database is not configured' } });
    const body = registerSchema.parse(req.body || {});
    const hash = await bcrypt.hash(body.password, 12);
    const result = await dbTransaction(async (connection) => { const [raw] = await connection.execute('INSERT INTO users(email,password_hash,role,account_type,is_adult_verified) VALUES(?, ?,\'user\',\'email\',?)', [body.email.toLowerCase(), hash, body.isAdultVerified]); const userId = raw.insertId; await connection.execute('INSERT INTO profiles(user_id,display_name) VALUES(?,?)', [userId, body.displayName || null]); await connection.execute('INSERT INTO wallets(user_id) VALUES(?)', [userId]); return userId; });
    res.status(201).json({ id: result, email: body.email.toLowerCase() });
}
catch (e) {
    if (e.code === 'ER_DUP_ENTRY')
        return res.status(409).json({ error: { code: 'EMAIL_EXISTS', message: 'Email already registered' } });
    next(e);
} });
app.post('/api/auth/login', async (req, res) => { if (!dbConfigured)
    return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Database is not configured' } }); const rows = await dbQuery('SELECT id,email,password_hash,role,status FROM users WHERE email=? LIMIT 1', [req.body?.email]); const user = rows[0]; if (!user || user.status !== 'active' || !user.password_hash || !(await bcrypt.compare(String(req.body?.password || ''), user.password_hash)))
    return res.status(401).json({ error: { code: 'INVALID_CREDENTIALS', message: 'Invalid credentials' } }); res.cookie('flirra_session', String(user.id), { httpOnly: true, sameSite: 'lax', secure: env.NODE_ENV === 'production', signed: true, maxAge: 86400000 }); res.json({ id: user.id, email: user.email, role: user.role }); });
app.post('/api/auth/logout', (req, res) => { res.clearCookie('flirra_session'); res.status(204).end(); });
app.get('/api/users', async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load profiles' } });
    const limit = Math.min(Number(req.query.limit) || 24, 100);
    const rows = await dbQuery('SELECT u.id,p.display_name,p.gender,p.bio,u.created_at FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.role=\'user\' AND u.status=\'active\' ORDER BY u.created_at DESC LIMIT ?', [limit]);
    res.json({ data: rows });
}
catch (e) {
    next(e);
} });
app.get('/api/gifts', async (_req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load gifts' } });
    res.json({ data: await dbQuery('SELECT id,name,coin_cost,asset_url,active FROM gifts WHERE active=TRUE ORDER BY id ASC') });
}
catch (e) {
    next(e);
} });
app.get('/api/coins/packages', async (_req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load coin packages' } });
    res.json({ data: await dbQuery('SELECT id,name,purchased_coins,bonus_coins,price,currency,popular,active FROM coin_packages WHERE active=TRUE ORDER BY display_order ASC,id ASC') });
}
catch (e) {
    next(e);
} });
app.get('/api/wallet/me', async (_req, res) => res.status(401).json({ error: { code: 'AUTH_REQUIRED', message: 'Sign in is required to load wallet data' } }));
const protectedList = (handler) => (req, res, next) => requireAdmin(req, res, () => handler(req, res, next));
app.get('/api/admin/settings', protectedList(async (_req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load settings' } });
    res.json({ data: await getSettings() });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/roles', protectedList(async (_req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load roles' } });
    res.json({ data: await dbQuery('SELECT id,name FROM roles ORDER BY name') });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/notifications', protectedList(async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load notifications' } });
    const p = pageOf(req.query);
    res.json({ data: await dbQuery('SELECT id,title,message,audience,channel,status,scheduled_at,created_at FROM notification_campaigns ORDER BY created_at DESC LIMIT ? OFFSET ?', [p.pageSize, p.offset]), pagination: p });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/users', protectedList(async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load users' } });
    const p = pageOf(req.query);
    res.json({ data: await listUsers(p, String(req.query.q || '')), pagination: p });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/creators', protectedList(async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load creators' } });
    const p = pageOf(req.query);
    res.json({ data: await listCreators(p), pagination: p });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/coin-packages', protectedList(async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load packages' } });
    const p = pageOf(req.query);
    res.json({ data: await listPackages(p), pagination: p });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/gifts', protectedList(async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load gifts' } });
    const p = pageOf(req.query);
    res.json({ data: await listGifts(p), pagination: p });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/reports', protectedList(async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load reports' } });
    const p = pageOf(req.query);
    res.json({ data: await listReports(p), pagination: p });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/activity-logs', protectedList(async (req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load audit logs' } });
    const p = pageOf(req.query);
    res.json({ data: await listAuditLogs(p), pagination: p });
}
catch (e) {
    next(e);
} }));
app.get('/api/admin/dashboard', requireAdmin, async (_req, res, next) => { try {
    if (!dbConfigured)
        return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load dashboard metrics' } });
    const [users, creators, calls, revenue, withdrawals] = await Promise.all([dbQuery('SELECT COUNT(*) count FROM users WHERE role=\'user\''), dbQuery('SELECT COUNT(*) count FROM users WHERE role=\'creator\''), dbQuery('SELECT COUNT(*) count FROM call_sessions WHERE status=\'connected\''), dbQuery('SELECT COALESCE(SUM(amount),0) total FROM payments WHERE status=\'succeeded\''), dbQuery('SELECT COALESCE(SUM(amount),0) total FROM withdrawals WHERE status=\'pending\'')]);
    res.json({ users: users[0]?.count || 0, creators: creators[0]?.count || 0, activeCalls: calls[0]?.count || 0, grossRevenue: revenue[0]?.total || 0, pendingWithdrawals: withdrawals[0]?.total || 0 });
}
catch (e) {
    next(e);
} });
const adminQueries = { users: 'SELECT u.id,u.email,u.role,u.status,u.created_at,p.display_name FROM users u LEFT JOIN profiles p ON p.user_id=u.id ORDER BY u.created_at DESC LIMIT ? OFFSET ?', creators: 'SELECT u.id,p.display_name,u.status,u.created_at FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.role=\'creator\' ORDER BY u.created_at DESC LIMIT ? OFFSET ?', transactions: 'SELECT id,provider_payment_id reference_id,user_id,status,amount,currency,created_at FROM payments ORDER BY created_at DESC LIMIT ? OFFSET ?', withdrawals: 'SELECT id,user_id,amount,status,created_at FROM withdrawals ORDER BY created_at DESC LIMIT ? OFFSET ?', gifts: 'SELECT id,name,coin_cost,asset_url,active FROM gifts ORDER BY id DESC LIMIT ? OFFSET ?', reports: 'SELECT id,reporter_id,reported_user_id,reason,status,created_at FROM reports ORDER BY created_at DESC LIMIT ? OFFSET ?', messages: 'SELECT id,conversation_id,sender_id,body,created_at FROM messages ORDER BY created_at DESC LIMIT ? OFFSET ?', calls: 'SELECT id,request_id,room_name,status,connected_at,ended_at FROM call_sessions ORDER BY id DESC LIMIT ? OFFSET ?', live: 'SELECT id,host_user_id,status,room_name,started_at,ended_at FROM live_streams ORDER BY started_at DESC LIMIT ? OFFSET ?', 'activity-logs': 'SELECT id,admin_user_id,action,target_type,target_id,created_at FROM admin_audit_logs ORDER BY created_at DESC LIMIT ? OFFSET ?' };
for (const [module, sql] of Object.entries(adminQueries))
    app.get(`/api/admin/${module}`, requireAdmin, async (req, res, next) => { try {
        if (!dbConfigured)
            return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Configure MySQL to load records' } });
        const limit = Math.min(Number(req.query.limit) || 25, 100), offset = Math.max(Number(req.query.offset) || 0, 0);
        res.json({ data: await dbQuery(sql, [limit, offset]), pagination: { limit, offset } });
    }
    catch (e) {
        next(e);
    } });
app.use('/media/public', express.static(path.join(root, 'storage/public'), { fallthrough: false }));
app.get('/admin/login', (_req, res) => { res.clearCookie('flirra_local_admin', { path: '/' }); res.sendFile(path.join(root, 'admin-login.html')); });
app.use('/admin', async (req, res, next) => { if (req.path === '/login')
    return next(); try {
    const user = await getSessionUser(req);
    if (!user || !['admin', 'super_admin'].includes(user.role))
        return res.redirect('/admin/login');
    next();
}
catch (e) {
    next(e);
} });
app.use(express.static(root, { extensions: ['html'] }));
app.use((req, res) => { if (req.path.startsWith('/api/'))
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API route not found' } }); res.sendFile(path.join(root, 'index.html')); });
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' } }); });
