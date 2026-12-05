import Stripe from 'stripe';
import { env, dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
export async function stripeWebhook(req, res) { if (!env.STRIPE_SECRET_KEY || !env.STRIPE_WEBHOOK_SECRET)
    return res.status(503).json({ error: { code: 'STRIPE_NOT_CONFIGURED', message: 'Stripe webhooks are not configured' } }); if (!dbConfigured)
    return res.status(503).json({ error: { code: 'DATABASE_NOT_CONFIGURED', message: 'Database is not configured' } }); let event; try {
    event = new Stripe(env.STRIPE_SECRET_KEY).webhooks.constructEvent(req.body, req.headers['stripe-signature'], env.STRIPE_WEBHOOK_SECRET);
}
catch {
    return res.status(400).json({ error: { code: 'INVALID_SIGNATURE', message: 'Invalid Stripe signature' } });
} try {
    if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type)) {
        const s = event.data.object, meta = s.metadata || {}, paymentId = Number(meta.paymentId);
        await dbTransaction(async (c) => { const [p] = await c.execute('SELECT * FROM payments WHERE id=? FOR UPDATE', [paymentId]); if (!p[0] || p[0].status === 'succeeded')
            return; if (s.amount_total !== Math.round(Number(p[0].amount) * 100) || String(s.currency).toUpperCase() !== String(p[0].currency).toUpperCase())
            throw new Error('Stripe payment mismatch'); const [pkg] = await c.execute('SELECT purchased_coins,bonus_coins FROM coin_packages WHERE id=?', [p[0].coin_package_id]); await c.execute('UPDATE payments SET status=\'succeeded\' WHERE id=?', [paymentId]); await c.execute('INSERT INTO wallets(user_id) VALUES(?) ON DUPLICATE KEY UPDATE user_id=user_id', [p[0].user_id]); await c.execute('UPDATE wallets SET purchased_coins=purchased_coins+?,promotional_coins=promotional_coins+? WHERE user_id=?', [pkg[0].purchased_coins, pkg[0].bonus_coins, p[0].user_id]); await c.execute('INSERT INTO wallet_ledger(user_id,account_type,entry_type,amount,reference_id,description) VALUES(?,\'purchased\',\'credit\',?,?,?)', [p[0].user_id, pkg[0].purchased_coins, `payment:${paymentId}:purchased`, 'Stripe purchase']); if (pkg[0].bonus_coins)
            await c.execute('INSERT INTO wallet_ledger(user_id,account_type,entry_type,amount,reference_id,description) VALUES(?,\'promotional\',\'credit\',?,?,?)', [p[0].user_id, pkg[0].bonus_coins, `payment:${paymentId}:bonus`, 'Stripe bonus']); });
    }
    else if (['charge.refunded', 'charge.dispute.created'].includes(event.type)) {
        const o = event.data.object;
        await dbQuery('UPDATE payments SET status=?,refunded_amount=COALESCE(refunded_amount,0)+? WHERE provider_payment_id=?', ['refunded', Number(o.amount_refunded || 0) / 100, o.payment_intent || o.id]);
    }
    res.json({ received: true });
}
catch {
    res.status(500).json({ error: { code: 'WEBHOOK_PROCESSING_FAILED', message: 'Webhook processing failed' } });
} }
