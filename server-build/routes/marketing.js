import { Router } from 'express';
import multer from 'multer';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { dbConfigured } from '../config/env.js';
import { dbQuery, dbTransaction } from '../database/pool.js';
import { getSessionUser, recordAudit } from '../auth/session.js';
import { listEligibleCampaigns, resolveCheckoutOffer, sanitizeTemplate } from '../domain/marketing.js';
import { sendIntegrationTestEmail } from '../integrations/diagnostics.js';
const r = Router();
const fail = (res, code, message, status = 400) => res.status(status).json({ error: { code, message } });
const page = (q) => { const n = Math.max(1, Number(q.page) || 1), size = Math.min(100, Math.max(1, Number(q.pageSize) || 25)); return { page: n, pageSize: size, offset: (n - 1) * size }; };
const json = (v) => { if (v === null || v === undefined)
    return null; if (typeof v === 'object')
    return v; try {
    return JSON.parse(String(v));
}
catch {
    return null;
} };
const asDate = (v) => v ? new Date(String(v)) : null;
const campaignTypes = ['welcome', 'first_purchase', 'repurchase', 'limited_time', 'discounted_package', 'bonus_package', 'seasonal', 'special_event', 'banner', 'announcement'];
const campaignStatuses = ['draft', 'scheduled', 'active', 'paused', 'expired', 'archived'];
const couponTypes = ['percentage', 'fixed', 'bonus_coins'];
async function admin(req, res, superOnly = false) {
    if (!dbConfigured) {
        fail(res, 'DATABASE_NOT_CONFIGURED', 'Configure MySQL for marketing management', 503);
        return null;
    }
    const u = await getSessionUser(req);
    if (!u) {
        fail(res, 'UNAUTHENTICATED', 'Administrator session required', 401);
        return null;
    }
    if (!['admin', 'super_admin'].includes(u.role)) {
        fail(res, 'FORBIDDEN', 'Administrator permission required', 403);
        return null;
    }
    if (superOnly && u.role !== 'super_admin') {
        fail(res, 'FORBIDDEN', 'Super administrator permission required', 403);
        return null;
    }
    return u;
}
const campaignInput = z.object({
    internalName: z.string().trim().min(2).max(120), title: z.string().trim().min(1).max(160), subtitle: z.string().max(255).nullable().optional(), description: z.string().max(10000).nullable().optional(), campaignType: z.enum(campaignTypes), priority: z.number().int().min(-100000).max(100000).default(0), status: z.enum(campaignStatuses).default('draft'),
    artworkUrl: z.string().url().nullable().optional(), backgroundImageUrl: z.string().url().nullable().optional(), floatingIconUrl: z.string().url().nullable().optional(), desktopArtworkUrl: z.string().url().nullable().optional(), mobileArtworkUrl: z.string().url().nullable().optional(), backgroundColor: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), gradientStart: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), gradientEnd: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), accentColor: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), buttonColor: z.string().regex(/^#[0-9a-f]{6}$/i).nullable().optional(), animationStyle: z.string().max(40).nullable().optional(), decorativeElements: z.record(z.string(), z.any()).nullable().optional(),
    originalPrice: z.number().nonnegative().nullable().optional(), discountedPrice: z.number().nonnegative().nullable().optional(), discountPercent: z.number().min(0).max(100).nullable().optional(), fixedDiscount: z.number().nonnegative().nullable().optional(), purchasedCoins: z.number().int().nonnegative().nullable().optional(), bonusCoins: z.number().int().nonnegative().nullable().optional(), currency: z.string().length(3).transform(v => v.toUpperCase()).nullable().optional(), featuredPackageId: z.number().int().positive().nullable().optional(), packageIds: z.array(z.number().int().positive()).default([]), placements: z.array(z.string().max(50)).default(['popup']), maxRedemptions: z.number().int().positive().nullable().optional(), maxRedemptionsPerUser: z.number().int().positive().nullable().optional(), startAt: z.string().nullable().optional(), endAt: z.string().nullable().optional(), timezone: z.string().max(80).nullable().optional(), countdownEnabled: z.boolean().default(false), automaticActivation: z.boolean().default(true), automaticExpiration: z.boolean().default(true), primaryButtonText: z.string().max(80).nullable().optional(), secondaryButtonText: z.string().max(80).nullable().optional(), destination: z.string().max(120).nullable().optional(), audienceType: z.string().max(50).default('all_eligible'), countries: z.array(z.string().max(80)).default([]), selectedUserIds: z.array(z.number().int().positive()).default([]), minimumCoinBalance: z.number().int().nonnegative().nullable().optional()
}).superRefine((v, ctx) => { if (v.endAt && v.startAt && new Date(v.endAt).getTime() <= new Date(v.startAt).getTime())
    ctx.addIssue({ code: 'custom', path: ['endAt'], message: 'End time must be after start time' }); if (v.discountedPrice !== null && v.discountedPrice !== undefined && v.originalPrice !== null && v.originalPrice !== undefined && v.discountedPrice > v.originalPrice)
    ctx.addIssue({ code: 'custom', path: ['discountedPrice'], message: 'Discounted price cannot exceed original price' }); });
const couponInput = z.object({ code: z.string().trim().min(3).max(80).transform(v => v.toUpperCase()), name: z.string().trim().min(1).max(120), description: z.string().max(500).nullable().optional(), couponType: z.enum(couponTypes), discountValue: z.number().nonnegative(), currency: z.string().length(3).transform(v => v.toUpperCase()).nullable().optional(), eligiblePackageIds: z.array(z.number().int().positive()).default([]), minimumPurchase: z.number().nonnegative().nullable().optional(), maximumDiscount: z.number().nonnegative().nullable().optional(), startsAt: z.string().nullable().optional(), expiresAt: z.string().nullable().optional(), totalUsageLimit: z.number().int().positive().nullable().optional(), perUserUsageLimit: z.number().int().positive().nullable().optional(), firstPurchaseOnly: z.boolean().default(false), audience: z.record(z.string(), z.any()).nullable().optional(), status: z.enum(['draft', 'active', 'paused', 'expired', 'archived']).default('draft') }).superRefine((v, ctx) => { if (v.couponType === 'percentage' && v.discountValue > 100)
    ctx.addIssue({ code: 'custom', path: ['discountValue'], message: 'Percentage cannot exceed 100' }); if (v.expiresAt && v.startsAt && new Date(v.expiresAt).getTime() <= new Date(v.startsAt).getTime())
    ctx.addIssue({ code: 'custom', path: ['expiresAt'], message: 'Expiry must be after start' }); });
function campaignRow(row) { return { ...row, decorative_elements: json(row.decorative_elements), target: { audienceType: row.audience_type || 'all_eligible', countries: json(row.countries) || [], selectedUserIds: json(row.selected_user_ids) || [], minimumCoinBalance: row.minimum_coin_balance }, placements: row.placement_list ? String(row.placement_list).split(',').filter(Boolean) : ['popup'], packageIds: row.package_ids ? String(row.package_ids).split(',').filter(Boolean).map(Number) : [] }; }
function csv(rows) { const keys = Object.keys(rows[0] || {}), safe = (v) => { const s = String(v ?? '').replaceAll('"', '""'); return /^[=+\-@]/.test(s) ? `'${s}` : `"${s}"`; }; return [keys.join(','), ...rows.map(x => keys.map(k => safe(x[k])).join(','))].join('\n'); }
r.get('/admin/marketing/campaigns', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    const p = page(req.query), where = ['c.archived_at IS NULL'], params = [];
    const q = String(req.query.q || '').trim();
    if (q) {
        where.push('(c.internal_name LIKE ? OR c.title LIKE ?)');
        params.push(`%${q}%`, `%${q}%`);
    }
    if (req.query.type) {
        where.push('c.campaign_type=?');
        params.push(String(req.query.type));
    }
    if (req.query.status) {
        where.push('c.status=?');
        params.push(String(req.query.status));
    }
    if (req.query.from) {
        where.push('(c.end_at IS NULL OR c.end_at>=?)');
        params.push(String(req.query.from));
    }
    if (req.query.to) {
        where.push('(c.start_at IS NULL OR c.start_at<=?)');
        params.push(String(req.query.to));
    }
    const rows = await dbQuery(`SELECT c.id,c.internal_name,c.title,c.subtitle,c.campaign_type,c.priority,c.status,c.artwork_url,c.discount_percent,c.original_price,c.discounted_price,c.currency,c.start_at,c.end_at,c.created_at,COUNT(DISTINCT ce.id) event_count,COUNT(DISTINCT CASE WHEN ce.event_type='impression' THEN ce.id END) impressions,COUNT(DISTINCT CASE WHEN ce.event_type='click' THEN ce.id END) clicks,COUNT(DISTINCT CASE WHEN ce.event_type='purchase' THEN ce.id END) conversions,COALESCE(SUM(ca.final_amount),0) revenue FROM marketing_campaigns c LEFT JOIN campaign_events ce ON ce.campaign_id=c.id LEFT JOIN campaign_checkout_attribution ca ON ca.campaign_id=c.id WHERE ${where.join(' AND ')} GROUP BY c.id ORDER BY c.priority DESC,c.created_at DESC LIMIT ? OFFSET ?`, [...params, p.pageSize, p.offset]);
    const count = await dbQuery(`SELECT COUNT(*) total FROM marketing_campaigns c WHERE ${where.join(' AND ')}`, params);
    const summary = await dbQuery(`SELECT COUNT(*) total,COALESCE(SUM(status='active'),0) active,COALESCE(SUM(status='scheduled'),0) scheduled FROM marketing_campaigns WHERE archived_at IS NULL`);
    const metrics = await dbQuery(`SELECT COUNT(*) impressions,COUNT(DISTINCT CASE WHEN event_type='click' THEN COALESCE(user_id,viewer_key) END) viewers,COUNT(CASE WHEN event_type='click' THEN 1 END) clicks FROM campaign_events`);
    res.json({ data: rows, summary: { ...summary[0], ...metrics[0] }, pagination: { ...p, total: Number(count[0]?.total || 0) }, filters: { q, type: req.query.type || null, status: req.query.status || null } });
}
catch (e) {
    next(e);
} });
r.get('/admin/marketing/campaigns/export', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    const rows = await dbQuery('SELECT id,internal_name,title,campaign_type,status,priority,start_at,end_at,created_at FROM marketing_campaigns WHERE archived_at IS NULL ORDER BY created_at DESC');
    await recordAudit(u.id, 'marketing.campaign.export', 'campaign', null, { rows: rows.length });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="flirra-campaigns.csv"').send(csv(rows));
}
catch (e) {
    next(e);
} });
r.get('/admin/marketing/campaigns/:id', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    const rows = await dbQuery(`SELECT c.*,t.audience_type,t.countries,t.selected_user_ids,t.minimum_coin_balance,GROUP_CONCAT(DISTINCT cp.coin_package_id) package_ids,GROUP_CONCAT(DISTINCT pl.placement) placement_list FROM marketing_campaigns c LEFT JOIN campaign_targeting t ON t.campaign_id=c.id LEFT JOIN campaign_packages cp ON cp.campaign_id=c.id LEFT JOIN campaign_placements pl ON pl.campaign_id=c.id WHERE c.id=? GROUP BY c.id`, [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Campaign not found', 404);
    res.json({ data: campaignRow(rows[0]) });
}
catch (e) {
    next(e);
} });
r.post('/admin/marketing/campaigns', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = campaignInput.parse(req.body || {});
    const id = await dbTransaction(async (c) => { const [x] = await c.execute(`INSERT INTO marketing_campaigns(internal_name,title,subtitle,description,campaign_type,priority,status,artwork_url,background_image_url,floating_icon_url,desktop_artwork_url,mobile_artwork_url,background_color,gradient_start,gradient_end,accent_color,button_color,animation_style,decorative_elements,original_price,discounted_price,discount_percent,fixed_discount,purchased_coins,bonus_coins,currency,featured_package_id,max_redemptions,max_redemptions_per_user,start_at,end_at,timezone,countdown_enabled,automatic_activation,automatic_expiration,primary_button_text,secondary_button_text,destination,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [b.internalName, b.title, b.subtitle || null, b.description || null, b.campaignType, b.priority, b.status, b.artworkUrl || null, b.backgroundImageUrl || null, b.floatingIconUrl || null, b.desktopArtworkUrl || null, b.mobileArtworkUrl || null, b.backgroundColor || null, b.gradientStart || null, b.gradientEnd || null, b.accentColor || null, b.buttonColor || null, b.animationStyle || null, b.decorativeElements ? JSON.stringify(b.decorativeElements) : null, b.originalPrice ?? null, b.discountedPrice ?? null, b.discountPercent ?? null, b.fixedDiscount ?? null, b.purchasedCoins ?? null, b.bonusCoins ?? null, b.currency || null, b.featuredPackageId ?? null, b.maxRedemptions ?? null, b.maxRedemptionsPerUser ?? null, asDate(b.startAt), asDate(b.endAt), b.timezone || null, b.countdownEnabled, b.automaticActivation, b.automaticExpiration, b.primaryButtonText || null, b.secondaryButtonText || null, b.destination || null, u.id]); const id = Number(x.insertId); await c.execute('INSERT INTO campaign_targeting(campaign_id,audience_type,countries,selected_user_ids,minimum_coin_balance) VALUES(?,?,?,?,?)', [id, b.audienceType, JSON.stringify(b.countries), JSON.stringify(b.selectedUserIds), b.minimumCoinBalance ?? null]); for (const [i, pkg] of b.packageIds.entries())
        await c.execute('INSERT INTO campaign_packages(campaign_id,coin_package_id,sort_order) VALUES(?,?,?)', [id, pkg, i]); return id; });
    await recordAudit(u.id, 'marketing.campaign.create', 'campaign', id, { status: b.status, type: b.campaignType });
    res.status(201).json({ data: { id } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', e.issues[0]?.message || 'Invalid campaign');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_CAMPAIGN', 'Internal campaign name already exists', 409);
    next(e);
} });
r.patch('/admin/marketing/campaigns/:id', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = campaignInput.partial().parse(req.body || {}), allowed = { internalName: 'internal_name', title: 'title', subtitle: 'subtitle', description: 'description', campaignType: 'campaign_type', priority: 'priority', status: 'status', artworkUrl: 'artwork_url', backgroundImageUrl: 'background_image_url', floatingIconUrl: 'floating_icon_url', desktopArtworkUrl: 'desktop_artwork_url', mobileArtworkUrl: 'mobile_artwork_url', backgroundColor: 'background_color', gradientStart: 'gradient_start', gradientEnd: 'gradient_end', accentColor: 'accent_color', buttonColor: 'button_color', animationStyle: 'animation_style', originalPrice: 'original_price', discountedPrice: 'discounted_price', discountPercent: 'discount_percent', fixedDiscount: 'fixed_discount', purchasedCoins: 'purchased_coins', bonusCoins: 'bonus_coins', currency: 'currency', featuredPackageId: 'featured_package_id', maxRedemptions: 'max_redemptions', maxRedemptionsPerUser: 'max_redemptions_per_user', startAt: 'start_at', endAt: 'end_at', timezone: 'timezone', countdownEnabled: 'countdown_enabled', automaticActivation: 'automatic_activation', automaticExpiration: 'automatic_expiration', primaryButtonText: 'primary_button_text', secondaryButtonText: 'secondary_button_text', destination: 'destination' };
    const sets = [];
    const vals = [];
    for (const [key, column] of Object.entries(allowed)) {
        if (b[key] !== undefined) {
            sets.push(`${column}=?`);
            vals.push(['startAt', 'endAt'].includes(key) ? asDate(b[key]) : (key === 'currency' ? String(b[key]).toUpperCase() : b[key]));
        }
    }
    await dbTransaction(async (c) => { if (sets.length) {
        vals.push(req.params.id);
        await c.execute(`UPDATE marketing_campaigns SET ${sets.join(',')} WHERE id=?`, vals);
    } if (b.audienceType !== undefined || Array.isArray(b.countries) || Array.isArray(b.selectedUserIds) || b.minimumCoinBalance !== undefined)
        await c.execute('INSERT INTO campaign_targeting(campaign_id,audience_type,countries,selected_user_ids,minimum_coin_balance) VALUES(?,?,?,?,?) ON DUPLICATE KEY UPDATE audience_type=VALUES(audience_type),countries=VALUES(countries),selected_user_ids=VALUES(selected_user_ids),minimum_coin_balance=VALUES(minimum_coin_balance)', [req.params.id, b.audienceType || 'all_eligible', JSON.stringify(b.countries || []), JSON.stringify(b.selectedUserIds || []), b.minimumCoinBalance ?? null]); if (Array.isArray(b.packageIds)) {
        await c.execute('DELETE FROM campaign_packages WHERE campaign_id=?', [req.params.id]);
        for (const [i, pkg] of b.packageIds.entries())
            await c.execute('INSERT INTO campaign_packages(campaign_id,coin_package_id,sort_order) VALUES(?,?,?)', [req.params.id, pkg, i]);
    } });
    await recordAudit(u.id, 'marketing.campaign.update', 'campaign', Number(req.params.id), { fields: Object.keys(req.body || {}) });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', e.issues[0]?.message || 'Invalid campaign');
    next(e);
} });
r.post('/admin/marketing/campaigns/:id/duplicate', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const c = await dbQuery('SELECT * FROM marketing_campaigns WHERE id=?', [req.params.id]);
    if (!c[0])
        return fail(res, 'NOT_FOUND', 'Campaign not found', 404);
    const base = c[0], name = `${base.internal_name} copy ${Date.now()}`;
    const x = await dbQuery('INSERT INTO marketing_campaigns(internal_name,title,subtitle,description,campaign_type,priority,status,artwork_url,background_image_url,floating_icon_url,desktop_artwork_url,mobile_artwork_url,background_color,gradient_start,gradient_end,accent_color,button_color,animation_style,decorative_elements,original_price,discounted_price,discount_percent,fixed_discount,purchased_coins,bonus_coins,currency,featured_package_id,max_redemptions,max_redemptions_per_user,start_at,end_at,timezone,countdown_enabled,automatic_activation,automatic_expiration,primary_button_text,secondary_button_text,destination,created_by) SELECT ?,title,subtitle,description,campaign_type,priority,\'draft\',artwork_url,background_image_url,floating_icon_url,desktop_artwork_url,mobile_artwork_url,background_color,gradient_start,gradient_end,accent_color,button_color,animation_style,decorative_elements,original_price,discounted_price,discount_percent,fixed_discount,purchased_coins,bonus_coins,currency,featured_package_id,max_redemptions,max_redemptions_per_user,NULL,NULL,timezone,countdown_enabled,automatic_activation,automatic_expiration,primary_button_text,secondary_button_text,destination,? FROM marketing_campaigns WHERE id=?', [name, u.id, req.params.id]);
    const id = Number(x.insertId);
    await dbQuery('INSERT INTO campaign_targeting(campaign_id,audience_type,countries,selected_user_ids,minimum_coin_balance) SELECT ?,audience_type,countries,selected_user_ids,minimum_coin_balance FROM campaign_targeting WHERE campaign_id=?', [id, req.params.id]);
    await dbQuery('INSERT INTO campaign_packages(campaign_id,coin_package_id,sort_order,price_override,bonus_coins_override) SELECT ?,coin_package_id,sort_order,price_override,bonus_coins_override FROM campaign_packages WHERE campaign_id=?', [id, req.params.id]);
    await recordAudit(u.id, 'marketing.campaign.duplicate', 'campaign', id, { sourceId: Number(req.params.id) });
    res.status(201).json({ data: { id } });
}
catch (e) {
    next(e);
} });
r.patch('/admin/marketing/campaigns/:id/status', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = z.object({ status: z.enum(campaignStatuses) }).parse(req.body || {});
    await dbQuery('UPDATE marketing_campaigns SET status=?,archived_at=IF(?=\'archived\',UTC_TIMESTAMP(),archived_at) WHERE id=?', [b.status, b.status, req.params.id]);
    await recordAudit(u.id, `marketing.campaign.${b.status}`, 'campaign', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid campaign status');
    next(e);
} });
r.post('/admin/marketing/campaigns/:id/artwork', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 }, fileFilter: (_req, file, cb) => cb(null, /^image\/(png|jpeg|webp)$/.test(file.mimetype)) }).single('file'); upload(req, res, async (err) => { try {
    if (err || !req.file)
        return fail(res, 'FILE_INVALID', 'A PNG, JPEG or WebP image is required');
    const b = req.file.buffer;
    const valid = (req.file.mimetype === 'image/jpeg' && b.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) || (req.file.mimetype === 'image/png' && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) || (req.file.mimetype === 'image/webp' && b.subarray(8, 12).toString() === 'WEBP');
    if (!valid)
        return fail(res, 'FILE_INVALID', 'Image signature does not match its type');
    const field = ['artworkUrl', 'backgroundImageUrl', 'floatingIconUrl', 'desktopArtworkUrl', 'mobileArtworkUrl'].includes(String(req.body.field)) ? String(req.body.field) : 'artworkUrl';
    const key = `marketing/${req.params.id}/${crypto.randomUUID()}.${req.file.mimetype.split('/')[1]}`, root = process.env.MEDIA_ROOT || path.join(process.cwd(), 'storage'), filePath = path.join(root, 'public', key);
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, b, { flag: 'wx' });
    const url = `/media/public/${key}`;
    const columns = { artworkUrl: 'artwork_url', backgroundImageUrl: 'background_image_url', floatingIconUrl: 'floating_icon_url', desktopArtworkUrl: 'desktop_artwork_url', mobileArtworkUrl: 'mobile_artwork_url' };
    await dbQuery(`UPDATE marketing_campaigns SET ${columns[field]}=? WHERE id=?`, [url, req.params.id]);
    await recordAudit(u.id, 'marketing.campaign.artwork', 'campaign', Number(req.params.id), { field });
    res.status(201).json({ data: { url, field } });
}
catch (e) {
    next(e);
} }); });
r.get('/admin/marketing/campaign-analytics', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    const where = ['1=1'], params = [];
    if (req.query.campaignId) {
        where.push('ce.campaign_id=?');
        params.push(Number(req.query.campaignId));
    }
    if (req.query.type) {
        where.push('c.campaign_type=?');
        params.push(String(req.query.type));
    }
    if (req.query.from) {
        where.push('ce.created_at>=?');
        params.push(String(req.query.from));
    }
    if (req.query.to) {
        where.push('ce.created_at<=?');
        params.push(String(req.query.to));
    }
    const rows = await dbQuery(`SELECT c.id,c.title,c.campaign_type,COUNT(CASE WHEN ce.event_type='impression' THEN 1 END) impressions,COUNT(DISTINCT CASE WHEN ce.event_type='click' THEN COALESCE(ce.user_id,ce.viewer_key) END) unique_viewers,COUNT(CASE WHEN ce.event_type='dismiss' THEN 1 END) dismissals,COUNT(CASE WHEN ce.event_type='click' THEN 1 END) clicks,COUNT(CASE WHEN ce.event_type='checkout_initiated' THEN 1 END) checkouts,COUNT(CASE WHEN ce.event_type='purchase' THEN 1 END) purchases,COALESCE(SUM(ca.final_amount),0) revenue FROM marketing_campaigns c LEFT JOIN campaign_events ce ON ce.campaign_id=c.id LEFT JOIN campaign_checkout_attribution ca ON ca.campaign_id=c.id WHERE ${where.join(' AND ')} GROUP BY c.id ORDER BY revenue DESC,clicks DESC`, params);
    res.json({ data: rows, summary: { impressions: rows.reduce((n, x) => n + Number(x.impressions || 0), 0), clicks: rows.reduce((n, x) => n + Number(x.clicks || 0), 0), purchases: rows.reduce((n, x) => n + Number(x.purchases || 0), 0) } });
}
catch (e) {
    next(e);
} });
r.get('/admin/marketing/campaign-analytics/export', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    const rows = await dbQuery('SELECT c.id,c.title,c.campaign_type,c.status,COUNT(CASE WHEN ce.event_type=\'impression\' THEN 1 END) impressions,COUNT(CASE WHEN ce.event_type=\'click\' THEN 1 END) clicks,COUNT(CASE WHEN ce.event_type=\'purchase\' THEN 1 END) purchases,COALESCE(SUM(ca.final_amount),0) revenue FROM marketing_campaigns c LEFT JOIN campaign_events ce ON ce.campaign_id=c.id LEFT JOIN campaign_checkout_attribution ca ON ca.campaign_id=c.id GROUP BY c.id ORDER BY c.created_at DESC');
    await recordAudit(u.id, 'marketing.analytics.export', 'campaign', null, { rows: rows.length });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="flirra-campaign-analytics.csv"').send(csv(rows));
}
catch (e) {
    next(e);
} });
r.get('/admin/marketing/campaign-analytics-accurate', async (req, res, next) => {
    const u = await admin(req, res);
    if (!u)
        return;
    try {
        const rows = await dbQuery(`SELECT c.id,c.title,c.campaign_type,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='impression') impressions,
  (SELECT COUNT(DISTINCT COALESCE(e.user_id,e.viewer_key)) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='click') unique_viewers,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='dismiss') dismissals,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='click') clicks,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='checkout_initiated') checkouts,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='purchase') purchases,
  COALESCE((SELECT SUM(a.final_amount) FROM campaign_checkout_attribution a WHERE a.campaign_id=c.id),0) revenue,
  (SELECT GROUP_CONCAT(DISTINCT a.currency ORDER BY a.currency SEPARATOR ',') FROM campaign_checkout_attribution a WHERE a.campaign_id=c.id) currencies
  FROM marketing_campaigns c WHERE c.archived_at IS NULL ORDER BY revenue DESC,c.created_at DESC`, []);
        const s = rows.reduce((x, row) => ({ impressions: x.impressions + Number(row.impressions || 0), clicks: x.clicks + Number(row.clicks || 0), purchases: x.purchases + Number(row.purchases || 0), viewers: x.viewers + Number(row.unique_viewers || 0) }), { impressions: 0, clicks: 0, purchases: 0, viewers: 0 });
        res.json({ data: rows, summary: s });
    }
    catch (e) {
        next(e);
    }
});
r.get('/admin/marketing/campaign-analytics-accurate/export', async (req, res, next) => {
    const u = await admin(req, res);
    if (!u)
        return;
    try {
        const rows = await dbQuery(`SELECT c.id,c.title,c.campaign_type,c.status,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='impression') impressions,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='click') clicks,
  (SELECT COUNT(*) FROM campaign_events e WHERE e.campaign_id=c.id AND e.event_type='purchase') purchases,
  COALESCE((SELECT SUM(a.final_amount) FROM campaign_checkout_attribution a WHERE a.campaign_id=c.id),0) revenue,
  (SELECT GROUP_CONCAT(DISTINCT a.currency ORDER BY a.currency SEPARATOR ',') FROM campaign_checkout_attribution a WHERE a.campaign_id=c.id) currencies
  FROM marketing_campaigns c WHERE c.archived_at IS NULL ORDER BY c.created_at DESC`, []);
        await recordAudit(u.id, 'marketing.analytics.export', 'campaign', null, { rows: rows.length });
        res.type('text/csv').set('Content-Disposition', 'attachment; filename="flirra-campaign-analytics.csv"').send(csv(rows));
    }
    catch (e) {
        next(e);
    }
});
r.get('/admin/marketing/coupons', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    const p = page(req.query), q = String(req.query.q || '').trim();
    const like = `%${q}%`;
    const rows = await dbQuery('SELECT c.*,COUNT(cr.id) redemptions,COALESCE(SUM(cr.discount_amount),0) total_discount FROM coupons c LEFT JOIN coupon_redemptions cr ON cr.coupon_id=c.id WHERE c.archived_at IS NULL AND (?=\'\' OR c.code LIKE ? OR c.name LIKE ?) GROUP BY c.id ORDER BY c.created_at DESC LIMIT ? OFFSET ?', [q, like, like, p.pageSize, p.offset]);
    const count = await dbQuery('SELECT COUNT(*) total FROM coupons WHERE archived_at IS NULL AND (?=\'\' OR code LIKE ? OR name LIKE ?)', [q, like, like]);
    res.json({ data: rows, pagination: { ...p, total: Number(count[0]?.total || 0) } });
}
catch (e) {
    next(e);
} });
r.get('/admin/marketing/coupons/export', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    const rows = await dbQuery('SELECT code,name,coupon_type,discount_value,currency,status,starts_at,expires_at,total_usage_limit,per_user_usage_limit FROM coupons WHERE archived_at IS NULL ORDER BY created_at DESC');
    await recordAudit(u.id, 'marketing.coupon.export', 'coupon', null, { rows: rows.length });
    res.type('text/csv').set('Content-Disposition', 'attachment; filename="flirra-coupons.csv"').send(csv(rows));
}
catch (e) {
    next(e);
} });
r.post('/admin/marketing/coupons', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = couponInput.parse(req.body || {}), x = await dbQuery('INSERT INTO coupons(code,name,description,coupon_type,discount_value,currency,eligible_package_ids,minimum_purchase,maximum_discount,starts_at,expires_at,total_usage_limit,per_user_usage_limit,first_purchase_only,audience,status,created_by) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [b.code, b.name, b.description || null, b.couponType, b.discountValue, b.currency || null, JSON.stringify(b.eligiblePackageIds), b.minimumPurchase ?? null, b.maximumDiscount ?? null, asDate(b.startsAt), asDate(b.expiresAt), b.totalUsageLimit ?? null, b.perUserUsageLimit ?? null, b.firstPurchaseOnly, b.audience ? JSON.stringify(b.audience) : null, b.status, u.id]);
    await recordAudit(u.id, 'marketing.coupon.create', 'coupon', x.insertId, { code: b.code });
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', e.issues[0]?.message || 'Invalid coupon');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_COUPON', 'Coupon code already exists', 409);
    next(e);
} });
r.patch('/admin/marketing/coupons/:id', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = couponInput.partial().parse(req.body || {}), allowed = { code: 'code', name: 'name', description: 'description', couponType: 'coupon_type', discountValue: 'discount_value', currency: 'currency', eligiblePackageIds: 'eligible_package_ids', minimumPurchase: 'minimum_purchase', maximumDiscount: 'maximum_discount', startsAt: 'starts_at', expiresAt: 'expires_at', totalUsageLimit: 'total_usage_limit', perUserUsageLimit: 'per_user_usage_limit', firstPurchaseOnly: 'first_purchase_only', audience: 'audience', status: 'status' }, sets = [];
    const vals = [];
    for (const [key, col] of Object.entries(allowed)) {
        if (b[key] !== undefined) {
            sets.push(`${col}=?`);
            const v = b[key];
            vals.push(['eligiblePackageIds', 'audience'].includes(key) ? JSON.stringify(v) : ['startsAt', 'expiresAt'].includes(key) ? asDate(v) : v);
        }
    }
    if (!sets.length)
        return fail(res, 'VALIDATION_ERROR', 'No coupon changes supplied');
    vals.push(req.params.id);
    await dbQuery(`UPDATE coupons SET ${sets.join(',')} WHERE id=?`, vals);
    await recordAudit(u.id, 'marketing.coupon.update', 'coupon', Number(req.params.id), { fields: Object.keys(req.body || {}) });
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid coupon');
    next(e);
} });
r.post('/admin/marketing/coupons/:id/duplicate', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const x = await dbQuery('INSERT INTO coupons(code,name,description,coupon_type,discount_value,currency,eligible_package_ids,minimum_purchase,maximum_discount,starts_at,expires_at,total_usage_limit,per_user_usage_limit,first_purchase_only,audience,status,created_by) SELECT CONCAT(code,\'_COPY_\',UNIX_TIMESTAMP()),name,description,coupon_type,discount_value,currency,eligible_package_ids,minimum_purchase,maximum_discount,NULL,NULL,total_usage_limit,per_user_usage_limit,first_purchase_only,audience,\'draft\',? FROM coupons WHERE id=?', [u.id, req.params.id]);
    await recordAudit(u.id, 'marketing.coupon.duplicate', 'coupon', x.insertId);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    next(e);
} });
r.patch('/admin/marketing/coupons/:id/status', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = z.object({ status: z.enum(['draft', 'active', 'paused', 'expired', 'archived']) }).parse(req.body || {});
    await dbQuery('UPDATE coupons SET status=?,archived_at=IF(?=\'archived\',UTC_TIMESTAMP(),archived_at) WHERE id=?', [b.status, b.status, req.params.id]);
    await recordAudit(u.id, `marketing.coupon.${b.status}`, 'coupon', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid coupon status');
    next(e);
} });
r.get('/admin/marketing/coupons/:id/redemptions', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    res.json({ data: await dbQuery('SELECT cr.id,cr.user_id,u.email,cr.payment_id,cr.discount_amount,cr.currency,cr.created_at FROM coupon_redemptions cr JOIN users u ON u.id=cr.user_id WHERE cr.coupon_id=? ORDER BY cr.created_at DESC LIMIT 200', [req.params.id]) });
}
catch (e) {
    next(e);
} });
r.get('/admin/marketing/email-templates', async (req, res, next) => { const u = await admin(req, res); if (!u)
    return; try {
    res.json({ data: await dbQuery('SELECT id,template_key,name,category,subject_template,body_html,active,created_at,updated_at FROM email_templates WHERE archived_at IS NULL ORDER BY name') });
}
catch (e) {
    next(e);
} });
r.post('/admin/marketing/email-templates', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = z.object({ templateKey: z.string().trim().min(2).max(80), name: z.string().trim().min(2).max(120), category: z.string().max(40), subjectTemplate: z.string().min(1).max(255), bodyHtml: z.string().min(1).max(50000), active: z.boolean().default(true) }).parse(req.body || {});
    const x = await dbQuery('INSERT INTO email_templates(template_key,name,category,subject_template,body_html,active,created_by) VALUES(?,?,?,?,?,?,?)', [b.templateKey, b.name, b.category, b.subjectTemplate, sanitizeTemplate(b.bodyHtml), b.active, u.id]);
    await recordAudit(u.id, 'marketing.email_template.create', 'email_template', x.insertId);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid email template');
    if (e.code === 'ER_DUP_ENTRY')
        return fail(res, 'DUPLICATE_TEMPLATE', 'Template key already exists', 409);
    next(e);
} });
r.patch('/admin/marketing/email-templates/:id', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = z.object({ name: z.string().trim().min(2).max(120).optional(), category: z.string().max(40).optional(), subjectTemplate: z.string().min(1).max(255).optional(), bodyHtml: z.string().min(1).max(50000).optional(), active: z.boolean().optional(), archived: z.boolean().optional() }).parse(req.body || {});
    const sets = [];
    const vals = [];
    for (const [key, col] of Object.entries({ name: 'name', category: 'category', subjectTemplate: 'subject_template', bodyHtml: 'body_html', active: 'active' })) {
        if (b[key] !== undefined) {
            sets.push(`${col}=?`);
            vals.push(key === 'bodyHtml' ? sanitizeTemplate(b[key]) : b[key]);
        }
    }
    if (b.archived !== undefined) {
        sets.push('archived_at=?');
        vals.push(b.archived ? new Date() : null);
    }
    if (!sets.length)
        return fail(res, 'VALIDATION_ERROR', 'No template changes supplied');
    vals.push(req.params.id);
    await dbQuery(`UPDATE email_templates SET ${sets.join(',')} WHERE id=?`, vals);
    await recordAudit(u.id, 'marketing.email_template.update', 'email_template', Number(req.params.id));
    res.json({ data: { updated: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid email template');
    next(e);
} });
r.post('/admin/marketing/email-templates/:id/duplicate', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const x = await dbQuery('INSERT INTO email_templates(template_key,name,category,subject_template,body_html,active,created_by) SELECT CONCAT(template_key,\'_copy_\',UNIX_TIMESTAMP()),CONCAT(name,\' copy\'),category,subject_template,body_html,FALSE,? FROM email_templates WHERE id=?', [u.id, req.params.id]);
    await recordAudit(u.id, 'marketing.email_template.duplicate', 'email_template', x.insertId);
    res.status(201).json({ data: { id: x.insertId } });
}
catch (e) {
    next(e);
} });
r.post('/admin/marketing/email-templates/:id/test', async (req, res, next) => { const u = await admin(req, res, true); if (!u)
    return; try {
    const b = z.object({ to: z.string().email() }).parse(req.body || {}), rows = await dbQuery('SELECT subject_template,body_html FROM email_templates WHERE id=? AND archived_at IS NULL', [req.params.id]);
    if (!rows[0])
        return fail(res, 'NOT_FOUND', 'Email template not found', 404);
    const sent = await sendIntegrationTestEmail(b.to, rows[0].subject_template, rows[0].body_html);
    await recordAudit(u.id, 'marketing.email_template.test', 'email_template', Number(req.params.id), { to: b.to, accepted: sent.accepted.length });
    res.json({ data: { sent: sent.accepted.length > 0, accepted: sent.accepted.length, rejected: sent.rejected.length } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'A valid recipient is required');
    res.status(502).json({ error: { code: 'EMAIL_SEND_FAILED', message: 'The test email was not accepted' } });
} });
r.get('/marketing/active', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Marketing offers are not configured', 503);
    const u = await getSessionUser(req);
    const campaigns = await listEligibleCampaigns(u?.id || null, req.query.placement ? String(req.query.placement) : undefined);
    res.json({ data: campaigns });
}
catch (e) {
    next(e);
} });
r.post('/marketing/events', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Marketing events are not configured', 503);
    const b = z.object({ campaignId: z.number().int().positive(), eventType: z.enum(['impression', 'click', 'dismiss', 'checkout_initiated', 'purchase']), placement: z.string().max(50).optional(), viewerKey: z.string().max(160).optional(), metadata: z.record(z.string(), z.any()).optional() }).parse(req.body || {});
    const u = await getSessionUser(req);
    if (b.eventType === 'impression' && b.viewerKey) {
        const recent = await dbQuery('SELECT id FROM campaign_events WHERE campaign_id=? AND event_type=\'impression\' AND viewer_key=? AND created_at>=DATE_SUB(UTC_TIMESTAMP(),INTERVAL 1 DAY) LIMIT 1', [b.campaignId, b.viewerKey]);
        if (recent.length)
            return res.json({ data: { recorded: false } });
    }
    await dbQuery('INSERT INTO campaign_events(campaign_id,user_id,event_type,placement,viewer_key,metadata) VALUES(?,?,?,?,?,?)', [b.campaignId, u?.id || null, b.eventType, b.placement || null, b.viewerKey || null, b.metadata ? JSON.stringify(b.metadata) : null]);
    res.status(201).json({ data: { recorded: true } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Invalid campaign event');
    next(e);
} });
r.post('/marketing/coupons/validate', async (req, res, next) => { try {
    if (!dbConfigured)
        return fail(res, 'DATABASE_NOT_CONFIGURED', 'Coupons are not configured', 503);
    const u = await getSessionUser(req);
    if (!u || u.accountType === 'guest')
        return fail(res, 'AUTHENTICATION_REQUIRED', 'Sign in to redeem a coupon', 401);
    const b = z.object({ code: z.string().min(3), packageId: z.number().int().positive(), campaignId: z.number().int().positive().optional() }).parse(req.body || {});
    const offer = await resolveCheckoutOffer({ packageId: b.packageId, userId: u.id, campaignId: b.campaignId, couponCode: b.code });
    res.json({ data: { valid: true, discountAmount: offer.discountAmount, finalAmount: offer.finalAmount, currency: offer.currency } });
}
catch (e) {
    if (e instanceof z.ZodError)
        return fail(res, 'VALIDATION_ERROR', 'Coupon and package are required');
    res.status(422).json({ error: { code: e.code || 'COUPON_INVALID', message: e.message || 'Coupon is invalid' } });
} });
export default r;
