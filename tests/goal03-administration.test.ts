import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {validateProviderUrl} from '../src/integrations/diagnostics.js';

const routes=readFileSync('src/routes/admin.ts','utf8');
const auth=readFileSync('src/routes/auth.ts','utf8');
const oauth=readFileSync('src/auth/oauth.ts','utf8');
const ui=readFileSync('admin-final.js','utf8');
const migration=readFileSync('database/migrations/017_admin_preferences.sql','utf8');

describe('Goal 03 administration and integrations',()=>{
  it('exposes protected moderation, administrator, role and audit workflows',()=>{
    for(const path of ["r.get('/reports'","r.patch('/reports/:id/status'","r.post('/admin-users/invite'","r.get('/admin-users/:id/sessions'","r.post('/roles'","r.patch('/roles/:roleId'","r.get('/activity-logs'","r.get('/activity-logs/:id'"])expect(routes).toContain(path);
    expect(routes).toContain('FINAL_SUPER_ADMIN');
  });
  it('exposes real profile, account and session controls without dummy profile data',()=>{
    for(const path of ["r.get('/profile'","r.patch('/profile'","r.post('/profile/photo'","r.get('/account'","r.patch('/account/preferences'","r.post('/account/change-password'","r.post('/account/email-change'"])expect(routes).toContain(path);
    expect(auth).toContain("adminAuth.post('/confirm-email'");
    expect(ui).toContain('goal3OpenProfile');
    expect(ui).toContain('goal3OpenAccount');
    expect(ui).not.toContain('Alex Davis');
  });
  it('exposes provider diagnostics, real tests and SMTP test email',()=>{
    expect(routes).toContain("r.get('/integrations/diagnostics'");
    expect(routes).toContain("r.post('/integrations/:service/test'");
    expect(routes).toContain("r.post('/integrations/smtp/test-email'");
    expect(oauth).toContain("resolveIntegration(provider)");
    expect(ui).toContain('goal3IntegrationTest');
    expect(ui).toContain('goal3OpenSmtpTestEmail');
  });
  it('keeps the provider destination guard safe for production',()=>{
    const old=process.env.NODE_ENV;process.env.NODE_ENV='production';expect(()=>validateProviderUrl('http://127.0.0.1:3001')).toThrow('Private provider destinations are not allowed');expect(()=>validateProviderUrl('https://provider.example')).not.toThrow();if(old===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=old;
  });
  it('adds only non-destructive administrator preferences storage',()=>{
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS admin_preferences');
    expect(migration).not.toMatch(/DROP TABLE|TRUNCATE|DELETE FROM/i);
  });
});
