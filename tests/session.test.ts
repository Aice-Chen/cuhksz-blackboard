import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-session-test-'));
process.env.BB_SYNC_HOME = path.join(temporary, 'state');
const store = await import('../src/store.js');
const session = await import('../src/session.js');
const { Blackboard } = await import('../src/blackboard.js');
const auth = await import('../src/auth.js');
const cookie = (name: string, value: string, domain = 'bb.cuhk.edu.cn', cookiePath = '/') =>
  ({ name, value, domain, path: cookiePath, expires: -1, httpOnly: true, secure: domain !== '127.0.0.1', sameSite: 'Lax' as const });
after(async () => { assert.equal(path.dirname(temporary), os.tmpdir()); await fs.rm(temporary, { recursive: true, force: true }); });

test('session merge preserves SSO/browser storage and concurrent updates without restoring stale values', () => {
  const baseline = { cookies: [cookie('JSESSIONID','old'),cookie('MSISAuth','sso','sts.cuhk.edu.cn','/adfs')],
    origins: [{origin:'https://sts.cuhk.edu.cn',localStorage:[{name:'device',value:'remembered'}]}] };
  const next = {cookies: [cookie('JSESSIONID','rotated'),baseline.cookies[1],cookie('course','new')],origins:[]};
  const merged = session.mergeSessionStates(baseline,next,baseline);
  assert.equal(merged.cookies.find(c=>c.name==='JSESSIONID')!.value,'rotated');
  assert.deepEqual(merged.origins,baseline.origins);
  const latest = {...baseline,cookies:[cookie('JSESSIONID','newer-login'),baseline.cookies[1]]};
  const stale = session.mergeSessionStates(baseline,next,latest);
  assert.equal(stale.cookies.find(c=>c.name==='JSESSIONID')!.value,'newer-login');
  assert.ok(stale.cookies.find(c=>c.name==='course'));
  const pruned = session.relevantState({...baseline,cookies:[...baseline.cookies,cookie('unrelated','secret','.bing.com')]},'https://bb.cuhk.edu.cn');
  assert.equal(pruned.cookies.length,2);
});

function loginHtml(base: string, target?: string) {
  const u = new URL('/adfs/oauth2/authorize',base);
  u.search = new URLSearchParams({response_type:'code',client_id:'4b71b947-7b0d-4611-b47e-0ec37aabfd5e',
    redirect_uri:new URL('/webapps/bb-SSOIntegrationOAuth2-BBLEARN/authValidate/getCode',base).href}).toString();
  return `<form id="login" action="/webapps/bb-SSOIntegrationDemo-BBLEARN/execute/authValidate/customLogin"><input name="login" type="button" onclick='location.href=(${JSON.stringify(target || u.href)})'></form>`;
}
test('SSO target extraction accepts only the observed OAuth flow and never evaluates executable input', () => {
  const base='http://127.0.0.1:1234';
  assert.ok(session.schoolLoginUrl(loginHtml(base),base));
  assert.equal(session.schoolLoginUrl(loginHtml(base,'https://other.example/adfs/oauth2/authorize'),base),null);
  assert.equal(session.schoolLoginUrl(loginHtml(base).replace('location.href=', 'fetch('),base),null);
  assert.equal(session.schoolLoginUrl(loginHtml(base).replace('response_type=code','response_type=token'),base),null);
  assert.equal(session.schoolLoginUrl(loginHtml(base).replace('location.href=', 'location.href=process.exit(1);location.href='),base),null);
  assert.ok(session.looksLikeLogin(loginHtml(base),base,base));
});

test('HTTP renewal persists rotated cookies, shares one SSO recovery, retries queries, and survives fresh processes', async () => {
  let mode='normal', generation=1, ssoCalls=0, rootCalls=0, callbackCalls=0, challengeCalls=0, extraGets=0;
  let rotate=false;
  const issued=new Set(['bb1']);
  const logout='<a href="/webapps/login/?action=logout">Logout</a>';
  const courseLink='<a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1&url=">TEST1000 Course</a>';
  const server=http.createServer((req,res)=>{
    const base=`http://${req.headers.host}`, u=new URL(req.url!,base), cookies=req.headers.cookie || '';
    assert.equal(req.method,'GET','SSO recovery must not submit passwords or generic forms');
    const token=cookies.match(/(?:^|;\s*)JSESSIONID=([^;]*)/)?.[1];
    const valid=token && issued.has(token);
    res.setHeader('content-type','text/html');
    if(u.pathname==='/') {rootCalls++;res.end(valid?logout:loginHtml(base));return;}
    if(u.pathname==='/adfs/oauth2/authorize') {
      ssoCalls++;
      if(mode==='network') {res.writeHead(503);res.end('Unavailable');return;}
      if(mode==='external') {res.writeHead(302,{location:'http://127.0.0.1:1/steal'});res.end();return;}
      if(mode==='challenge' || !cookies.includes('MSISAuth=sso')) {res.writeHead(302,{location:'/adfs/ls/'});res.end();return;}
      res.writeHead(302,{location:'/webapps/bb-SSOIntegrationOAuth2-BBLEARN/authValidate/getCode?code=DO_NOT_LOG'});res.end();return;
    }
    if(u.pathname==='/adfs/ls/') {challengeCalls++;res.end('<input type="password">');return;}
    if(u.pathname.endsWith('/authValidate/getCode')) {
      callbackCalls++; const next='bb'+(++generation);issued.add(next);
      res.writeHead(302,{location:'/webapps/portal/execute/defaultTab','set-cookie':`JSESSIONID=${next}; Path=/; HttpOnly; SameSite=Lax`});res.end();return;
    }
    if(u.pathname.startsWith('/webapps/portal/')) {
      if(!valid) {res.end(loginHtml(base));return;}
      if(rotate) {
        rotate=false;const next='bb'+(++generation);issued.delete(token!);issued.add(next);
        res.setHeader('set-cookie',`JSESSIONID=${next}; Path=/; HttpOnly; SameSite=Lax`);
      }
      res.end(logout+courseLink);return;
    }
    if(u.pathname==='/webapps/blackboard/extra') {extraGets++;res.end(valid?logout+'payload':loginHtml(base));return;}
    res.writeHead(404);res.end('unknown');
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const base=`http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await store.writeJson(path.join(store.dataDir,'config.json'),{baseUrl:base,downloadRoot:path.join(temporary,'downloads'),courseDirectories:{},browserChannel:'msedge'});
    const initial={cookies:[cookie('JSESSIONID','bb1','127.0.0.1'),cookie('MSISAuth','sso','127.0.0.1','/adfs')],origins:[{origin:base,localStorage:[{name:'device',value:'remembered'}]}]};
    await store.writeJson(session.stateFile,initial);
    rotate=true;
    assert.equal((await auth.authStatus()).authenticated,true);
    let saved=await store.readJson<any>(session.stateFile,{});
    assert.notEqual(saved.cookies.find((c:any)=>c.name==='JSESSIONID').value,'bb1');
    assert.deepEqual(saved.origins,initial.origins);
    rotate=true;
    const ordinary=await Blackboard.open();
    try {assert.equal((await ordinary.courses()).length,1);}finally{await ordinary.close();}
    assert.equal(ssoCalls,0);
    const restored=await promisify(execFile)(process.execPath,['--import','tsx',path.resolve('src/cli.ts'),'status'],{env:process.env});
    assert.equal(JSON.parse(restored.stdout).authenticated,true);assert.ok(!restored.stdout.includes('MSISAuth'));
    issued.clear();
    const a=await Blackboard.open(), b=await Blackboard.open();
    try {
      const result=await Promise.all([a.courses(),b.courses()]);assert.equal(result[0].length,1);assert.equal(result[1].length,1);
    }finally{await Promise.all([a.close(),b.close()]);}
    assert.equal(ssoCalls,1,'concurrent callers must reuse the one recovered session');assert.equal(callbackCalls,1);
    // Also recover expiry after a client has already made successful requests.
    const active=await Blackboard.open();
    try {await active.courses();issued.clear();assert.ok((await active.html(base+'/webapps/blackboard/extra')).includes('payload'));}
    finally{await active.close();}
    assert.equal(extraGets,2);assert.equal(ssoCalls,2);
    assert.equal((await auth.authStatus()).authenticated,true);
    assert.equal((await store.readJson<any>(session.loginFile,{})).recovery.method,'http');
    const newSession=await fs.readFile(session.stateFile,'utf8');
    await session.saveSession(initial,{...initial,cookies:[...initial.cookies,cookie('JSESSIONID','stale-path','127.0.0.1','/webapps/blackboard')]},base);
    assert.equal(await fs.readFile(session.stateFile,'utf8'),newSession,'old requests must not restore path cookies after renewal');
    // A challenge stops before reaching its password/MFA page; state is preserved and attempts are throttled.
    issued.clear();mode='challenge';
    const before=await fs.readFile(session.stateFile,'utf8');
    const expired=await auth.authStatus();assert.equal(expired.connection,'expired');
    assert.equal(challengeCalls,0);assert.equal(await fs.readFile(session.stateFile,'utf8'),before);
    const count=ssoCalls;await auth.authStatus();assert.equal(ssoCalls,count);
    // Network faults never erase the last valid state or create an interactive browser.
    await store.writeJson(session.loginFile,{});mode='network';
    assert.equal((await auth.authStatus()).connection,'unavailable');
    assert.equal(await fs.readFile(session.stateFile,'utf8'),before);
    await store.writeJson(session.loginFile,{});mode='external';
    assert.equal((await auth.authStatus()).connection,'expired');assert.equal(await fs.readFile(session.stateFile,'utf8'),before);
    assert.ok(rootCalls>0);
    const files=await fs.readdir(store.dataDir);assert.ok(!files.some(f=>f.endsWith('.lock')));assert.ok(!files.includes('browser-profile'));
  } finally {server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));}
});
