import { Router } from 'express';
import crypto from 'node:crypto';
import Stripe from 'stripe';
import { z } from 'zod';
import { dbConfigured, env } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { getSessionUser } from '../auth/session.js';
const r = Router();
const fail = (res, c, m, s = 400) => res.status(s).json({ error: { code: c, message: m } });
async function current(req, res) { if (!dbConfigured) {
    fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL for wallet operations', 503);
    return null;
} const u = await getSessionUser(req); if (!u)
    fail(res, 'UNAUTHENTICATED', 'Authentication required', 401); return u; }
const key = (v) => String(v || crypto.randomUUID());
r.get('/wallet', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    await dbQuery('INSERT IGNORE INTO wallets(user_id) VALUES(?)', [u.id]);
    const w = await dbQuery('SELECT purchased_coins,promotional_coins,earned_coins,pending_earned_coins,available_earned_coins,available_cash,reserved_cash,total_withdrawn FROM wallets WHERE user_id=?', [u.id]);
    const activity = await dbQuery('SELECT id,kind,amount_coins,reference_id,created_at FROM wallet_transactions WHERE user_id=? ORDER BY created_at DESC LIMIT 100', [u.id]);
    res.json({ data: { wallet: w[0], activity } });
}
catch (e) {
    next(e);
} });
r.get('/wallet/packages', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL for coin packages', 503);
    res.json({ data: await dbQuery('SELECT id,name,purchased_coins,bonus_coins,price,currency,popular FROM coin_packages WHERE active=TRUE AND archived_at IS NULL ORDER BY display_order,id') });
}
catch (e) {
    next(e);
} });
r.post('/wallet/checkout', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    if (!env.STRIPE_SECRET_KEY)
        return fail(res, 'STRIPE_NOT_CONFIGURED', 'Stripe customer payments are not configured', 503);
    const b = z.object({ packageId: z.number().int().positive(), idempotencyKey: z.string().min(16).max(160) }).parse(req.body || {});
    const p = await dbQuery('SELECT * FROM coin_packages WHERE id=? AND active=TRUE AND archived_at IS NULL LIMIT 1', [b.packageId]);
    if (!p[0])
        return fail(res, 'PACKAGE_UNAVAILABLE', 'Coin package is unavailable', 409);
    const existing = await dbQuery('SELECT stripe_checkout_session_id FROM payments WHERE idempotency_key=?', [b.idempotencyKey]);
    if (existing[0])
        return res.json({ data: { sessionId: existing[0].stripe_checkout_session_id, pending: true } });
    const stripe = new Stripe(env.STRIPE_SECRET_KEY);
    const payment = await dbQuery('INSERT INTO payments(user_id,coin_package_id,provider,provider_payment_id,status,amount,currency,idempotency_key) VALUES(?,?,?,?,?,?,?,?)', [u.id, p[0].id, 'stripe', `checkout:${b.idempotencyKey}`, 'pending', p[0].price, p[0].currency, b.idempotencyKey]);
    const session = await stripe.checkout.sessions.create({ mode: 'payment', line_items: [{ price_data: { currency: String(p[0].currency).toLowerCase(), unit_amount: Math.round(Number(p[0].price) * 100), product_data: { name: p[0].name } }, quantity: 1 }], success_url: `${env.APP_URL}/wallet?payment=pending`, cancel_url: `${env.APP_URL}/wallet?payment=cancelled`, metadata: { paymentId: String(payment.insertId), userId: String(u.id), packageId: String(p[0].id) } }, { idempotencyKey: b.idempotencyKey });
    await dbQuery('UPDATE payments SET stripe_checkout_session_id=? WHERE id=?', [session.id, payment.insertId]);
    res.status(201).json({ data: { sessionId: session.id, url: session.url, status: 'pending' } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid checkout request');
    next(e);
} });
r.post('/wallet/gifts', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ giftId: z.number().int().positive(), recipientId: z.number().int().positive(), quantity: z.number().int().min(1).max(20), idempotencyKey: z.string().min(16).max(160) }).parse(req.body || {});
    if (u.id === b.recipientId)
        return fail(res, 'SELF_GIFT', 'Self-gifting is not allowed', 422);
    const g = await dbQuery('SELECT id,coin_cost FROM gifts WHERE id=? AND active=TRUE AND archived_at IS NULL', [b.giftId]);
    if (!g[0])
        return fail(res, 'GIFT_UNAVAILABLE', 'Gift unavailable', 409);
    const total = Number(g[0].coin_cost) * b.quantity;
    const result = await dbTransaction(async (c) => { const [seen] = await c.execute('SELECT id FROM gift_transactions WHERE idempotency_key=? FOR UPDATE', [b.idempotencyKey]); if (seen[0])
        return seen[0].id; const [w] = await c.execute('SELECT purchased_coins,promotional_coins,earned_coins FROM wallets WHERE user_id=? FOR UPDATE', [u.id]); if (!w[0] || Number(w[0].purchased_coins) + Number(w[0].promotional_coins) + Number(w[0].earned_coins) < total)
        throw Object.assign(new Error('Insufficient coin balance'), { code: 'INSUFFICIENT_BALANCE' }); let remaining = total; const purchased = Math.min(Number(w[0].purchased_coins), remaining); remaining -= purchased; const promo = Math.min(Number(w[0].promotional_coins), remaining); remaining -= promo; await c.execute('UPDATE wallets SET purchased_coins=purchased_coins-?,promotional_coins=promotional_coins-?,earned_coins=earned_coins-? WHERE user_id=?', [purchased, promo, remaining, u.id]); const [x] = await c.execute('INSERT INTO gift_transactions(gift_id,sender_id,recipient_id,coin_cost,earnings_coins,idempotency_key) VALUES(?,?,?,?,0,?)', [b.giftId, u.id, b.recipientId, total, b.idempotencyKey]); await c.execute('INSERT INTO wallet_transactions(user_id,kind,amount_coins,reference_id) VALUES(?,?,?,?)', [u.id, 'gift_sent', -total, `gift:${x.insertId}`]); return x.insertId; });
    res.status(201).json({ data: { id: result, confirmed: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid gift request');
    if (e.code === 'INSUFFICIENT_BALANCE')
        return fail(res, 'INSUFFICIENT_BALANCE', e.message, 409);
    next(e);
} });
r.post('/wallet/convert', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ earnedCoins: z.number().int().positive(), idempotencyKey: z.string().min(16).max(160) }).parse(req.body || {});
    const s = await dbQuery('SELECT setting_value FROM platform_settings WHERE setting_key=\'earnings\'');
    const cfg = s[0] ? JSON.parse(s[0].setting_value) : null;
    if (!cfg?.enabled)
        return fail(res, 'EARNINGS_DISABLED', 'Earnings are unavailable', 409);
    const result = await dbTransaction(async (c) => { const [rate] = await c.execute('SELECT id,coin_rate_minor_units,currency,platform_percent,user_percent FROM earnings_conversion_rates ORDER BY effective_from DESC LIMIT 1 FOR SHARE'); if (!rate[0])
        throw Object.assign(new Error('Conversion rate unavailable'), { code: 'RATE_UNAVAILABLE' }); const [w] = await c.execute('SELECT available_earned_coins FROM wallets WHERE user_id=? FOR UPDATE', [u.id]); if (!w[0] || Number(w[0].available_earned_coins) < b.earnedCoins)
        throw Object.assign(new Error('Insufficient earned coins'), { code: 'INSUFFICIENT_EARNED' }); const gross = b.earnedCoins * Number(rate[0].coin_rate_minor_units), fee = Math.floor(gross * Number(rate[0].platform_percent) / 100), net = gross - fee; const [x] = await c.execute('INSERT INTO coin_conversion_requests(user_id,rate_id,earned_coins,gross_amount_minor,platform_fee_minor,user_amount_minor,currency,idempotency_key) VALUES(?,?,?,?,?,?,?,?)', [u.id, rate[0].id, b.earnedCoins, gross, fee, net, rate[0].currency, b.idempotencyKey]); await c.execute('UPDATE wallets SET available_earned_coins=available_earned_coins-?,available_cash=available_cash+?/100 WHERE user_id=?', [b.earnedCoins, net, u.id]); return x.insertId; });
    res.status(201).json({ data: { id: result, confirmed: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid conversion request');
    if (e.code === 'INSUFFICIENT_EARNED')
        return fail(res, 'INSUFFICIENT_EARNED', e.message, 409);
    next(e);
} });
r.post('/wallet/withdraw', async (req, res, next) => { try {
    const u = await current(req, res);
    if (!u)
        return;
    const b = z.object({ amount: z.number().positive(), currency: z.string().length(3), payoutMethod: z.string().min(2).max(60), idempotencyKey: z.string().min(16).max(160) }).parse(req.body || {});
    const s = await dbQuery('SELECT setting_value FROM platform_settings WHERE setting_key=\'earnings\'');
    const cfg = s[0] ? JSON.parse(s[0].setting_value) : null;
    if (!cfg)
        return fail(res, 'SETTINGS_UNAVAILABLE', 'Withdrawal settings unavailable', 503);
    if (b.amount < Number(cfg.minimumWithdrawal) || cfg.maximumWithdrawal && b.amount > Number(cfg.maximumWithdrawal))
        return fail(res, 'WITHDRAWAL_LIMIT', 'Withdrawal amount is outside configured limits', 422);
    const id = await dbTransaction(async (c) => { const [w] = await c.execute('SELECT available_cash,reserved_cash FROM wallets WHERE user_id=? FOR UPDATE', [u.id]); if (!w[0] || Number(w[0].available_cash) - Number(w[0].reserved_cash) < b.amount)
        throw Object.assign(new Error('Insufficient cash balance'), { code: 'INSUFFICIENT_CASH' }); const [x] = await c.execute('INSERT INTO withdrawal_requests(user_id,amount,processing_fee,net_amount,currency,payout_method,status,reserved_at) VALUES(?,?,?,?,?,?,\'reserved\',UTC_TIMESTAMP())', [u.id, b.amount, Number(cfg.processingFee || 0), b.amount - Number(cfg.processingFee || 0), b.currency, b.payoutMethod]); await c.execute('UPDATE wallets SET reserved_cash=reserved_cash+?,available_cash=available_cash-? WHERE user_id=?', [b.amount, b.amount, u.id]); await c.execute('INSERT INTO withdrawal_status_history(withdrawal_id,to_status,notes) VALUES(?,\'reserved\',\'Funds reserved\')', [x.insertId]); return x.insertId; });
    res.status(201).json({ data: { id, status: 'reserved' } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid withdrawal request');
    if (e.code === 'INSUFFICIENT_CASH')
        return fail(res, 'INSUFFICIENT_CASH', e.message, 409);
    next(e);
} });
export default r;
