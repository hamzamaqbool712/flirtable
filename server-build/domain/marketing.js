import { dbQuery } from '../database/pool.js';
const json = (value) => { if (value === null || value === undefined)
    return null; if (typeof value === 'object')
    return value; try {
    return JSON.parse(String(value));
}
catch {
    return null;
} };
const money = (value) => Math.max(0, Math.round(Number(value || 0) * 100) / 100);
async function audienceEligible(campaign, userId) {
    const target = campaign.target || {};
    const audience = String(target.audienceType || 'all_eligible');
    if (audience === 'all_eligible')
        return true;
    if (!userId)
        return audience === 'guests';
    const users = await dbQuery('SELECT u.id,u.account_type,u.status,u.email_verified_at,u.created_at,u.last_login_at,COALESCE(w.purchased_coins,0)+COALESCE(w.promotional_coins,0)+COALESCE(w.earned_coins,0) coin_balance FROM users u LEFT JOIN wallets w ON w.user_id=u.id WHERE u.id=? LIMIT 1', [userId]);
    const user = users[0];
    if (!user || user.status === 'deleted')
        return false;
    if (audience === 'guests')
        return user.account_type === 'guest';
    if (audience === 'registered')
        return user.account_type !== 'guest';
    if (audience === 'new_users')
        return new Date(user.created_at).getTime() >= Date.now() - 7 * 86400000;
    if (audience === 'verified_users')
        return Boolean(user.email_verified_at);
    if (audience === 'never_purchased') {
        const rows = await dbQuery('SELECT id FROM payments WHERE user_id=? AND status IN (\'succeeded\',\'completed\') LIMIT 1', [userId]);
        return !rows.length;
    }
    if (audience === 'previous_purchasers') {
        const rows = await dbQuery('SELECT id FROM payments WHERE user_id=? AND status IN (\'succeeded\',\'completed\') LIMIT 1', [userId]);
        return rows.length > 0;
    }
    if (audience === 'returning_users')
        return user.last_login_at ? new Date(user.last_login_at).getTime() <= Date.now() - 30 * 86400000 : false;
    if (audience === 'inactive_users')
        return user.last_login_at ? new Date(user.last_login_at).getTime() <= Date.now() - 30 * 86400000 : true;
    if (audience === 'below_balance')
        return Number(user.coin_balance) <= Number(target.minimumCoinBalance || 0);
    if (audience === 'selected_users') {
        const ids = Array.isArray(target.selectedUserIds) ? target.selectedUserIds.map(Number) : [];
        return ids.includes(Number(userId));
    }
    return false;
}
export async function eligibleCampaign(campaignId, userId, placement) {
    const rows = await dbQuery(`SELECT c.*,t.audience_type audience_type,t.countries,t.selected_user_ids,t.minimum_coin_balance,p.id package_id,p.name package_name,p.purchased_coins package_purchased_coins,p.bonus_coins package_bonus_coins,p.price package_price,p.currency package_currency,p.artwork_url package_artwork_url,cp.price_override,cp.bonus_coins_override
    FROM marketing_campaigns c LEFT JOIN campaign_targeting t ON t.campaign_id=c.id LEFT JOIN campaign_packages cp ON cp.campaign_id=c.id LEFT JOIN coin_packages p ON p.id=cp.coin_package_id
    WHERE c.id=? AND c.archived_at IS NULL AND c.status IN ('active','scheduled') AND (c.start_at IS NULL OR c.start_at<=UTC_TIMESTAMP()) AND (c.end_at IS NULL OR c.end_at>UTC_TIMESTAMP())`, [campaignId]);
    if (!rows.length)
        return null;
    const first = rows[0];
    const target = { audienceType: first.audience_type || 'all_eligible', countries: json(first.countries) || [], selectedUserIds: json(first.selected_user_ids) || [], minimumCoinBalance: first.minimum_coin_balance };
    if (!await audienceEligible({ ...first, target }, userId))
        return null;
    const placements = String(first.destination || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (placement && placements.length && !placements.includes(placement))
        return null;
    return { ...first, target, packages: rows.filter(x => x.package_id).map(x => ({ id: Number(x.package_id), name: x.package_name, purchasedCoins: Number(x.package_purchased_coins || 0), bonusCoins: Number((x.bonus_coins_override ?? x.package_bonus_coins) || 0), price: money(x.price_override ?? x.package_price), currency: x.package_currency, artworkUrl: x.package_artwork_url })) };
}
export async function listEligibleCampaigns(userId, placement) {
    const ids = await dbQuery(`SELECT id FROM marketing_campaigns WHERE archived_at IS NULL AND status IN ('active','scheduled') AND (start_at IS NULL OR start_at<=UTC_TIMESTAMP()) AND (end_at IS NULL OR end_at>UTC_TIMESTAMP()) ORDER BY priority DESC,created_at DESC`);
    const out = [];
    for (const row of ids) {
        const c = await eligibleCampaign(Number(row.id), userId, placement);
        if (c)
            out.push({ id: c.id, title: c.title, subtitle: c.subtitle, description: c.description, campaignType: c.campaign_type, artworkUrl: c.artwork_url, desktopArtworkUrl: c.desktop_artwork_url, mobileArtworkUrl: c.mobile_artwork_url, backgroundImageUrl: c.background_image_url, backgroundColor: c.background_color, gradientStart: c.gradient_start, gradientEnd: c.gradient_end, accentColor: c.accent_color, buttonColor: c.button_color, primaryButtonText: c.primary_button_text, secondaryButtonText: c.secondary_button_text, destination: c.destination, countdownEnabled: Boolean(c.countdown_enabled), endAt: c.end_at, discountPercent: c.discount_percent, originalPrice: c.original_price, discountedPrice: c.discounted_price, currency: c.currency, purchasedCoins: c.purchased_coins, bonusCoins: c.bonus_coins, packages: c.packages });
    }
    return out;
}
export async function resolveCheckoutOffer(input) {
    const packages = await dbQuery('SELECT id,price,currency,bonus_coins,active,archived_at FROM coin_packages WHERE id=? LIMIT 1', [input.packageId]);
    const pkg = packages[0];
    if (!pkg || !pkg.active || pkg.archived_at)
        throw Object.assign(new Error('Coin package is unavailable'), { code: 'PACKAGE_UNAVAILABLE' });
    const original = money(pkg.price);
    let discount = 0;
    let campaignId = null;
    let couponId = null;
    let bonusCoins = Number(pkg.bonus_coins || 0);
    if (input.campaignId) {
        const campaign = await eligibleCampaign(input.campaignId, input.userId);
        if (!campaign)
            throw Object.assign(new Error('Campaign is unavailable or you are not eligible'), { code: 'CAMPAIGN_UNAVAILABLE' });
        const selected = campaign.packages.find((x) => Number(x.id) === input.packageId);
        if (campaign.packages.length && !selected)
            throw Object.assign(new Error('This package is not part of the campaign'), { code: 'CAMPAIGN_PACKAGE_UNAVAILABLE' });
        campaignId = Number(campaign.id);
        if (selected) {
            if (selected.price < original)
                discount = original - selected.price;
            bonusCoins = selected.bonusCoins;
        }
        else if (campaign.discounted_price !== null && campaign.discounted_price !== undefined)
            discount = Math.min(original, Math.max(0, original - money(campaign.discounted_price)));
    }
    if (input.campaignId) {
        const campaign = await eligibleCampaign(input.campaignId, input.userId);
        if (!campaign)
            throw Object.assign(new Error('Campaign is unavailable or you are not eligible'), { code: 'CAMPAIGN_UNAVAILABLE' });
        const selected = campaign.packages.find((x) => Number(x.id) === input.packageId);
        if (campaign.packages.length && !selected)
            throw Object.assign(new Error('This package is not part of the campaign'), { code: 'CAMPAIGN_PACKAGE_UNAVAILABLE' });
        const redemptionCount = await dbQuery('SELECT COUNT(*) total FROM campaign_redemptions WHERE campaign_id=?', [campaign.id]);
        if (campaign.max_redemptions !== null && campaign.max_redemptions !== undefined && Number(redemptionCount[0]?.total || 0) >= Number(campaign.max_redemptions))
            throw Object.assign(new Error('Campaign redemption limit reached'), { code: 'CAMPAIGN_LIMIT_REACHED' });
        const userRedemptionCount = await dbQuery('SELECT COUNT(*) total FROM campaign_redemptions WHERE campaign_id=? AND user_id=?', [campaign.id, input.userId]);
        if (campaign.max_redemptions_per_user !== null && campaign.max_redemptions_per_user !== undefined && Number(userRedemptionCount[0]?.total || 0) >= Number(campaign.max_redemptions_per_user))
            throw Object.assign(new Error('Campaign user redemption limit reached'), { code: 'CAMPAIGN_USER_LIMIT_REACHED' });
        campaignId = Number(campaign.id);
        if (selected) {
            if (selected.price < original)
                discount = original - selected.price;
            bonusCoins = selected.bonusCoins;
        }
        else if (campaign.discounted_price !== null && campaign.discounted_price !== undefined)
            discount = Math.min(original, Math.max(0, original - money(campaign.discounted_price)));
    }
    if (input.couponCode) {
        const coupons = await dbQuery('SELECT * FROM coupons WHERE code=? AND archived_at IS NULL LIMIT 1', [input.couponCode.trim().toUpperCase()]);
        const coupon = coupons[0];
        if (!coupon)
            throw Object.assign(new Error('Coupon is invalid'), { code: 'COUPON_INVALID' });
        const now = Date.now();
        if (coupon.status !== 'active' || (coupon.starts_at && new Date(coupon.starts_at).getTime() > now) || (coupon.expires_at && new Date(coupon.expires_at).getTime() <= now))
            throw Object.assign(new Error('Coupon is not active'), { code: 'COUPON_INACTIVE' });
        if (coupon.currency && String(coupon.currency).toUpperCase() !== String(pkg.currency).toUpperCase())
            throw Object.assign(new Error('Coupon currency does not match'), { code: 'COUPON_CURRENCY_MISMATCH' });
        if (coupon.minimum_purchase && original < Number(coupon.minimum_purchase))
            throw Object.assign(new Error('Minimum purchase not met'), { code: 'COUPON_MINIMUM_NOT_MET' });
        const eligible = json(coupon.eligible_package_ids);
        if (Array.isArray(eligible) && eligible.length && !eligible.map(Number).includes(Number(input.packageId)))
            throw Object.assign(new Error('Coupon does not apply to this package'), { code: 'COUPON_PACKAGE_INVALID' });
        const audience = json(coupon.audience);
        if (audience && typeof audience === 'object') {
            const userRows = await dbQuery('SELECT account_type,created_at,email_verified_at FROM users WHERE id=? LIMIT 1', [input.userId]);
            const user = userRows[0];
            if (!user)
                throw Object.assign(new Error('Coupon audience is not eligible'), { code: 'COUPON_AUDIENCE_INVALID' });
            if (Array.isArray(audience.userIds) && !audience.userIds.map(Number).includes(Number(input.userId)))
                throw Object.assign(new Error('Coupon audience is not eligible'), { code: 'COUPON_AUDIENCE_INVALID' });
            if (audience.accountType && String(audience.accountType) !== String(user.account_type))
                throw Object.assign(new Error('Coupon audience is not eligible'), { code: 'COUPON_AUDIENCE_INVALID' });
            if (audience.verified === true && !user.email_verified_at)
                throw Object.assign(new Error('Coupon requires a verified account'), { code: 'COUPON_AUDIENCE_INVALID' });
        }
        const usage = await dbQuery('SELECT COUNT(*) total FROM coupon_redemptions WHERE coupon_id=?', [coupon.id]);
        if (coupon.total_usage_limit !== null && Number(usage[0]?.total || 0) >= Number(coupon.total_usage_limit))
            throw Object.assign(new Error('Coupon usage limit reached'), { code: 'COUPON_LIMIT_REACHED' });
        const userUsage = await dbQuery('SELECT COUNT(*) total FROM coupon_redemptions WHERE coupon_id=? AND user_id=?', [coupon.id, input.userId]);
        if (coupon.per_user_usage_limit !== null && Number(userUsage[0]?.total || 0) >= Number(coupon.per_user_usage_limit))
            throw Object.assign(new Error('Coupon already used'), { code: 'COUPON_USER_LIMIT_REACHED' });
        if (coupon.first_purchase_only) {
            const purchases = await dbQuery('SELECT id FROM payments WHERE user_id=? AND status IN (\'succeeded\',\'completed\') LIMIT 1', [input.userId]);
            if (purchases.length)
                throw Object.assign(new Error('Coupon is for first purchases only'), { code: 'COUPON_FIRST_PURCHASE_ONLY' });
        }
        const couponDiscount = coupon.coupon_type === 'percentage' ? original * (Number(coupon.discount_value) / 100) : coupon.coupon_type === 'fixed' ? Number(coupon.discount_value) : 0;
        discount = Math.min(original, discount + Math.min(coupon.maximum_discount !== null && coupon.maximum_discount !== undefined ? Number(coupon.maximum_discount) : couponDiscount, couponDiscount));
        if (coupon.coupon_type === 'bonus_coins')
            bonusCoins += Math.floor(Number(coupon.discount_value));
        couponId = Number(coupon.id);
    }
    return { packageId: Number(input.packageId), campaignId, couponId, originalAmount: original, discountAmount: money(discount), finalAmount: money(original - discount), currency: String(pkg.currency).toUpperCase(), bonusCoins };
}
export function sanitizeTemplate(value) { return value.replace(/<script[\s\S]*?>[\s\S]*?<\/script>/gi, '').replace(/\son\w+\s*=\s*(['"]).*?\1/gi, ''); }
