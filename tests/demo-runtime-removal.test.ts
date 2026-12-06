import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {describe,expect,it} from 'vitest';

const root=resolve(process.cwd());
const read=(file:string)=>readFileSync(resolve(root,file),'utf8');

describe('real admin runtime',()=>{
  it('does not load the legacy demo client or demo stylesheet',()=>{
    const shell=read('index.html');
    expect(shell).not.toContain('/demo.js');
    expect(shell).not.toContain('/demo.css');
  });

  it('does not contain the local administrator authentication bypass',()=>{
    expect(read('src/routes/auth.ts')).not.toContain('LOCAL_ADMIN_PASSWORD');
    expect(read('src/routes/auth.ts')).not.toContain('issueLocalAdminSession');
    expect(read('src/auth/session.ts')).not.toContain('localAdminEnabled');
  });

  it('keeps the compiled production entry free of demo health state',()=>{
    const compiled=read('server-build/app.js');
    expect(compiled).toContain("mode: 'production'");
    expect(compiled).not.toContain('demoMode');
    expect(compiled).not.toContain('DEMO_MODE');
  });
});
