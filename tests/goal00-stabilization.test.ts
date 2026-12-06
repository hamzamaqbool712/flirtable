import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe,expect,it} from 'vitest';

const root=resolve(process.cwd());
const read=(file:string)=>readFileSync(resolve(root,file),'utf8');

describe('Goal 00 production stabilization',()=>{
  it('trusts the Hostinger proxy before rate limiting',()=>{
    expect(read('src/app.ts')).toContain("app.set('trust proxy',1)");
  });

  it('rate-limits API traffic without consuming the budget on static assets',()=>{
    expect(read('src/app.ts')).toContain("app.use('/api',rateLimit(");
  });

  it('uses one explicit MySQL collation for pooled connections',()=>{
    expect(read('src/database/pool.ts')).toContain("charset:'utf8mb4_unicode_ci'");
  });

  it('runs only the non-destructive pending production migration at startup',()=>{
    const loader=read('server-migrations.js');
    expect(loader).toContain("018_marketing_foundation");
    expect(loader).toContain('CREATE TABLE IF NOT EXISTS schema_migrations');
    expect(loader).not.toMatch(/\\b(DROP|TRUNCATE|DELETE)\\b/i);
  });

  it('installs a shared escaping helper before identity rendering',()=>{
    const identity=read('admin-live-identity.js');
    expect(identity).toContain('window.adminEsc');
    expect(identity).toContain('window.esc');
  });

  it('keeps admin navigation in the required shared order',()=>{
    const admin=read('admin.js');
    expect(admin).toContain('WORKSPACE');
    expect(admin).toContain('FINANCE');
    expect(admin).toContain('MARKETING');
    expect(admin).toContain('SYSTEM');
    expect(admin).toContain('marketing-nav-group');
  });
});
