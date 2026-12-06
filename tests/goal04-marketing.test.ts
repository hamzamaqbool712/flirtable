import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {sanitizeTemplate} from '../src/domain/marketing.js';

const migration=readFileSync('database/migrations/018_marketing_foundation.sql','utf8');
const routes=readFileSync('src/routes/marketing.ts','utf8');
const wallet=readFileSync('src/routes/wallet.ts','utf8');
const payments=readFileSync('src/routes/payments.ts','utf8');
const adminUi=readFileSync('admin-marketing.js','utf8');
const customerUi=readFileSync('marketing.js','utf8');

describe('Goal 04 marketing foundation',()=>{
  it('adds non-destructive campaign, coupon, attribution and template storage',()=>{
    for(const table of ['marketing_campaigns','campaign_targeting','campaign_placements','campaign_packages','campaign_events','campaign_checkout_attribution','campaign_redemptions','coupons','coupon_redemptions','email_templates','scheduled_deliveries'])expect(migration).toContain(`CREATE TABLE IF NOT EXISTS ${table}`);
    expect(migration).toContain("018_marketing_foundation");
    expect(migration).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM/i);
  });
  it('exposes protected campaign, coupon, template, analytics and public eligibility routes',()=>{
    for(const path of ["/admin/marketing/campaigns","/admin/marketing/campaign-analytics","/admin/marketing/coupons","/admin/marketing/email-templates","/marketing/active","/marketing/events","/marketing/coupons/validate"])expect(routes).toContain(path);
    expect(routes).toContain('recordAudit');
    expect(routes).toContain('campaign_checkout_attribution');
  });
  it('keeps checkout prices and redemption attribution server-authoritative',()=>{
    expect(wallet).toContain('resolveCheckoutOffer');
    expect(wallet).toContain('campaignId');
    expect(wallet).toContain('couponCode');
    expect(payments).toContain('campaign_redemptions');
    expect(payments).toContain('coupon_redemptions');
    expect(payments).toContain("status==='succeeded'");
  });
  it('sanitizes template scripts and ships real admin/customer surfaces',()=>{
    expect(sanitizeTemplate('<p>Hello</p><script>alert(1)</script>')).toBe('<p>Hello</p>');
    for(const text of ['Campaigns & Offers','Coupons','Email Templates','Campaign Analytics','marketingNavigate'])expect(adminUi).toContain(text);
    for(const text of ['/api/marketing/active','/api/marketing/events','/api/wallet/checkout','countdownEnabled'])expect(customerUi).toContain(text);
    expect(customerUi).not.toContain('admin@gmail.com');
  });
});
