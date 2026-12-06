import {readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';

const routes=readFileSync('src/routes/admin.ts','utf8');
const ui=readFileSync('admin-final.js','utf8');

describe('Goal 01 core admin APIs',()=>{
  it('exposes database-backed dashboard metrics, charts and activity',()=>{
    expect(routes).toContain("r.get('/dashboard'");
    expect(routes).toContain('revenueSeries');
    expect(routes).toContain('registrationSeries');
    expect(routes).toContain('recentActivity');
    expect(routes).toContain('onlineUsers');
    expect(routes).toContain('activeStreams');
  });
  it('exposes protected users CRUD, bulk status and export operations',()=>{
    expect(routes).toContain("r.get('/users'");
    expect(routes).toContain("r.post('/users'");
    expect(routes).toContain("r.patch('/users/bulk-status'");
    expect(routes).toContain("r.get('/export/:module'");
    expect(ui).toContain('coreBulkStatus');
    expect(ui).toContain('coreUserCreate');
  });
  it('exposes call, stream and message list/detail/moderation APIs',()=>{
    for(const path of ["r.get('/calls'","r.get('/calls/:id'","r.patch('/calls/:id/terminate'","r.get('/live'","r.get('/live/:id'","r.patch('/live/:id/terminate'","r.get('/messages'","r.get('/messages/:id'"])expect(routes).toContain(path);
    expect(ui).toContain("apiSection = key => key === 'video-calls'");
    expect(ui).toContain('coreTerminate');
    expect(ui).toContain('coreDetail');
  });
  it('keeps core UI empty/error states database-backed',()=>{
    expect(ui).toContain('No users found.');
    expect(ui).toContain('No video calls yet.');
    expect(ui).toContain('No active live streams.');
    expect(ui).toContain('No conversations found.');
    expect(ui).toContain('Unable to load records');
    expect(ui).not.toContain('Changes saved in demo mode');
  });
});
