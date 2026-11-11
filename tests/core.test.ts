import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import type { Catalog, Resource } from '../src/types.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-sync-test-'));
process.env.BB_SYNC_HOME = path.join(temporary, 'state');
const store = await import('../src/store.js');
const parser = await import('../src/parse.js');
const downloads = await import('../src/download.js');
const { Blackboard } = await import('../src/blackboard.js');
const { LoginRequired } = await import('../src/types.js');
const { forEachConcurrent } = await import('../src/concurrency.js');
const jobs = await import('../src/jobs.js');

test('Windows path names, traversal and Content-Disposition are contained', () => {
  assert.equal(store.safeName('../CON.pdf'), '.._CON.pdf');
  assert.equal(store.safeName('CON.pdf'), '_CON.pdf');
  assert.equal(store.safeName('name. '), 'name');
  assert.throws(()=>store.inside(temporary,'..','escape.pdf'));
  assert.equal(downloads.dispositionName("attachment; filename*=UTF-8''%E8%AF%BE%E4%BB%B6.pdf"), '课件.pdf');
  assert.equal(downloads.dispositionName('attachment; filename="../../outside.pdf"'), '.._.._outside.pdf');
});

test('parser enumerates courses, nested folders and attachments while excluding announcements and UI icons', () => {
  const base='https://bb.example.test';
  const courses=parser.parseCourses('<a href=" /webapps/blackboard/execute/launcher?type=Course&id=_1_1&url=">CIE605326104808: CIE6053:AI Chips</a><a href="/webapps/blackboard/execute/viewCatalog?type=Course&id=_2_1">Other</a>',base);
  assert.equal(courses.length,1); assert.equal(courses[0].code,'CIE6053');
  const course=courses[0];
  const roots=parser.parseRoots('<div id="courseMenuPalette_contents"><a href="/webapps/blackboard/content/listContent.jsp?course_id=_1_1&content_id=_10_1">Content</a><a href="/webapps/blackboard/execute/announcement?course_id=_1_1">Announcements</a></div>',course,base);
  assert.equal(roots.length,1);
  const html='<ul id="content_listContainer">'+
    '<li id="contentListItem:_11_1"><h3><a href="/webapps/blackboard/content/listContent.jsp?course_id=_1_1&content_id=_11_1">Week 1</a></h3></li>'+
    '<li id="contentListItem:_12_1"><h3>Lab 1</h3><div class="details"><div class="detailsValue">Read this important instruction.</div><a href="/bbcswebdav/file.pdf">Lab.pdf (200 KB)</a><img src="/images/ci/icon.gif" alt="File"><a href="https://example.org/reference">Reference</a></div></li>'+
    '<li id="contentListItem:_13_1"><h3><a href="/webapps/blackboard/execute/announcement?course_id=_1_1">News</a></h3></li></ul>';
  const result=parser.parseContent(html,roots[0]);
  assert.equal(result.resources.length,4); assert.ok(result.recognized);
  assert.ok(result.resources.find(r=>r.kind==='page')!.body!.includes('important instruction'));
  assert.equal(result.resources.find(r=>r.kind==='file')!.name,'Lab.pdf');
  assert.equal(result.resources.filter(r=>r.kind==='link').length,1);
  const catalog:Catalog={course,resources:[...roots,...result.resources],warnings:[],scannedAt:''};
  assert.equal(downloads.selectedResources(catalog,['_1_1:_12_1']).length,3);
  assert.throws(()=>downloads.selectedResources(catalog,['unknown']));
});

test('downloads detect remote changes, preserve versions, recover corrupt/missing files, handle no ETag and reject login HTML', async () => {
  let body=Buffer.from('%PDF-first-version'); let etag='"one"'; let login=false; let useEtag=true; let notModified=0; let reject=false; let interrupt=false;
  const server=http.createServer((req,res)=>{
    if(reject){res.writeHead(500);res.end('server error');return;}
    if(login){res.writeHead(200,{'content-type':'text/html'});res.end('<html><input type="password"></html>');return;}
    if(useEtag && req.headers['if-none-match']===etag){notModified++;res.writeHead(304);res.end();return;}
    res.writeHead(200,{'content-type':'application/pdf','content-disposition':'attachment; filename="slides.pdf"','content-length':body.length,...(useEtag?{etag}:{})});
    if(interrupt){res.write(body.subarray(0,4));setImmediate(()=>res.destroy());return;}res.end(body);
  });
  await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));
  const base=`http://127.0.0.1:${(server.address() as any).port}`;
  const root=path.join(temporary,'downloads');
  await store.writeJson(path.join(store.dataDir,'config.json'),{baseUrl:base,downloadRoot:root,courseDirectories:{},browserChannel:'msedge'});
  const course={id:'_1_1',code:'TEST1000',name:'Test',url:base};
  const resource:Resource={id:'_1_1:_10_1',courseId:course.id,name:'Slides',kind:'file',url:base+'/bbcswebdav/slides',downloadUrl:base+'/bbcswebdav/slides',path:['Slides']};
  const catalog:Catalog={course,resources:[resource],scannedAt:'',warnings:[]};
  const client={baseUrl:base,cookieHeader:async()=>''} as unknown as import('../src/blackboard.js').Blackboard;
  try {
    const first=await downloads.downloadOne(client,resource,catalog); assert.equal(first.status,'downloaded');
    const again=await downloads.downloadOne(client,resource,catalog); assert.equal(again.status,'unchanged');assert.equal(notModified,1);
    body=Buffer.from('%PDF-second-version');etag='"two"';
    const update=await downloads.downloadOne(client,resource,catalog);assert.equal(update.status,'updated');
    const versions=path.join(path.dirname(first.file!),'.versions',store.key(resource.id));
    const archives=await fs.readdir(versions);assert.equal(archives.length,1);assert.equal(await fs.readFile(path.join(versions,archives[0]),'utf8'),'%PDF-first-version');
    await fs.writeFile(first.file!,'local edits');
    assert.equal((await downloads.downloadOne(client,resource,catalog)).status,'updated');
    await fs.unlink(first.file!);
    assert.equal((await downloads.downloadOne(client,resource,catalog)).status,'downloaded');
    useEtag=false;body=Buffer.from('%PDF-third-version');
    assert.equal((await downloads.downloadOne(client,resource,catalog)).status,'updated');
    assert.equal((await downloads.downloadOne(client,resource,catalog)).status,'unchanged');
    // Two unrelated resources sharing an original filename must not overwrite one another.
    const second={...resource,id:'_1_1:_20_1'};
    const secondDownload=await downloads.downloadOne(client,second,{...catalog,resources:[resource,second]});
    assert.notEqual(secondDownload.file,first.file);
    reject=true;await assert.rejects(downloads.downloadOne(client,resource,catalog),/HTTP 500/);reject=false;
    interrupt=true;await assert.rejects(downloads.downloadOne(client,resource,catalog));interrupt=false;
    login=true;await assert.rejects(downloads.downloadOne(client,resource,catalog),LoginRequired);
    assert.equal(await fs.readFile(first.file!,'utf8'),'%PDF-third-version');
    assert.equal((await fs.readdir(path.dirname(first.file!))).filter(x=>x.endsWith('.part')).length,0);
  } finally { server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r())); }
});

test('symlink or junction destinations are rejected',async()=>{
  const root=path.join(temporary,'link-test'); const outside=path.join(temporary,'outside');
  await fs.mkdir(root);await fs.mkdir(outside);
  await fs.symlink(outside,path.join(root,'redirect'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(downloads.ensureDirectory(root,path.join(root,'redirect','nested')),/符号链接/);
});

test('parallel jobs cap active transfers, preserve same-name files and receipts, and retry failures', async () => {
  let active = 0; let peak = 0; let requests = 0; let closed = false;
  const attempts = new Map<string, number>();
  const server = http.createServer((req, res) => {
    const name = req.url!; requests++;
    const attempt = (attempts.get(name) || 0) + 1; attempts.set(name, attempt);
    active++; peak = Math.max(peak, active);
    setTimeout(() => {
      active--;
      if (name.endsWith('/6') && attempt === 1) { res.writeHead(500); res.end('retry'); return; }
      const body = Buffer.from(`%PDF-unique-content-${name}`);
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-disposition': 'attachment; filename="slides.pdf"', 'content-length': body.length });
      res.end(body);
    }, 80);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as any).port}`;
  const root = path.join(temporary, 'parallel');
  await store.writeJson(path.join(store.dataDir, 'config.json'), { baseUrl: base, downloadRoot: root, courseDirectories: {}, browserChannel: 'msedge' });
  const course = { id: '_2_1', code: 'TEST2000', name: 'Concurrent', url: base };
  const folder: Resource = { id: '_2_1:folder', courseId: course.id, name: 'Week 1', kind: 'folder', url: base, path: ['Week 1'] };
  const files: Resource[] = Array.from({ length: 8 }, (_, i) => ({ id: `_2_1:${i}`, courseId: course.id, parentId: folder.id, name: `File ${i}`, kind: 'file', url: `${base}/bbcswebdav/${i}`, path: ['Week 1', `File ${i}`] }));
  const catalog: Catalog = { course, resources: [folder, ...files], scannedAt: '', warnings: [] };
  const client = { baseUrl: base, cookieHeader: async () => { assert.equal(closed, false); return ''; }, courses: async () => [course], scan: async () => catalog, close: async () => { assert.equal(active, 0); closed = true; } } as unknown as import('../src/blackboard.js').Blackboard;
  const open = Blackboard.open; Blackboard.open = async () => { closed = false; return client; };
  try {
    const first = await jobs.startJob([course.id], undefined, false);
    assert.equal(first.status, 'completed'); assert.equal(first.concurrency, 4);
    assert.equal(peak, 4); assert.equal(requests, 9); assert.equal(first.results.length, files.length);
    assert.ok(first.results.every(r => r.status === 'downloaded'));
    assert.equal(new Set(first.results.map(r => r.file!.toLowerCase())).size, files.length);
    const courseRoot = await downloads.courseDirectory(course);
    for (const result of first.results) {
      const resource = files.find(r => r.id === result.id)!;
      assert.equal(await fs.readFile(result.file!, 'utf8'), `%PDF-unique-content-${new URL(resource.url).pathname}`);
      const receipt = await store.readJson<any>(path.join(store.dataDir, 'receipts', store.key(courseRoot + resource.id) + '.json'), undefined);
      assert.equal(receipt.file, result.file); assert.equal(receipt.hash, await downloads.fileHash(result.file!));
    }
    const persisted = await jobs.getJob(first.id); assert.equal(persisted.results.length, files.length);
    const second = await jobs.startJob([course.id], undefined, false);
    assert.equal(second.status, 'completed'); assert.ok(second.results.every(r => r.status === 'unchanged'));
    assert.equal((await fs.readdir(path.dirname(first.results[0].file!))).length, files.length);
    assert.deepEqual(await fs.readdir(courseRoot), ['Week 1']);
  } finally { Blackboard.open = open; server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});

test('a fatal worker error stops pending work and waits for in-flight cleanup', async () => {
  let fail!: () => void; let finish!: () => void; let startedSecond!: () => void;
  const failureGate = new Promise<void>(r => { fail = r; });
  const finishGate = new Promise<void>(r => { finish = r; });
  const secondStarted = new Promise<void>(r => { startedSecond = r; });
  const started: number[] = []; let cleaned = false; let settled = false;
  const task = forEachConcurrent([0, 1, 2, 3], 2, async i => {
    started.push(i);
    if (i === 0) { await failureGate; throw new LoginRequired(); }
    startedSecond(); await finishGate; cleaned = true;
  });
  const rejection = assert.rejects(task, LoginRequired).then(() => { settled = true; });
  await secondStarted; fail(); await new Promise<void>(r => setImmediate(r));
  assert.equal(settled, false); assert.deepEqual(started, [0, 1]);
  finish(); await rejection; assert.equal(cleaned, true); assert.deepEqual(started, [0, 1]);
});

test('job retention preserves active jobs, receipts and configuration while keeping five finished jobs', async () => {
  const directory = path.join(store.dataDir, 'jobs');
  const configBefore = await fs.readFile(path.join(store.dataDir, 'config.json'), 'utf8');
  const receiptsBefore = await fs.readdir(path.join(store.dataDir, 'receipts'));
  const ids = Array.from({ length: 10 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, '0')}`);
  for (let i = 0; i < ids.length; i++) {
    await store.writeJson(path.join(directory, `${ids[i]}.json`), {
      id: ids[i], status: i === 8 ? 'running' : i === 9 ? 'queued' : ['completed', 'partial', 'failed'][i % 3],
      startedAt: new Date(Date.UTC(2100, 0, i + 1)).toISOString(), courseIds: [], results: [], warnings: []
    });
  }
  await jobs.pruneJobs();
  const remaining = (await fs.readdir(directory)).sort();
  assert.deepEqual(remaining, ids.slice(3).map(id => `${id}.json`).sort());
  assert.equal(await fs.readFile(path.join(store.dataDir, 'config.json'), 'utf8'), configBefore);
  assert.deepEqual(await fs.readdir(path.join(store.dataDir, 'receipts')), receiptsBefore);
});

test('browser cache cleanup preserves login data and rejects junctions; failed JSON writes leave no temp files', async () => {
  const profile = path.join(store.dataDir, 'browser-profile');
  const cache = path.join(profile, 'Default', 'Cache');
  const cookies = path.join(profile, 'Default', 'Network', 'Cookies');
  const localStorage = path.join(profile, 'Default', 'Local Storage', 'data');
  const outside = path.join(temporary, 'cache-outside');
  await fs.mkdir(cache, { recursive: true }); await fs.writeFile(path.join(cache, 'cached-page'), 'disposable');
  await fs.mkdir(path.dirname(cookies), { recursive: true }); await fs.writeFile(cookies, 'test-session');
  await fs.mkdir(path.dirname(localStorage), { recursive: true }); await fs.writeFile(localStorage, 'test-site-storage');
  await fs.mkdir(outside); await fs.writeFile(path.join(outside, 'preserve'), 'keep');
  await fs.symlink(outside, path.join(profile, 'GrShaderCache'), process.platform === 'win32' ? 'junction' : 'dir');
  const { clearBrowserCaches } = await import('../src/maintenance.js');
  const result = await clearBrowserCaches();
  assert.deepEqual(result.removed, ['Default/Cache']);
  assert.equal(await fs.readFile(cookies, 'utf8'), 'test-session');
  assert.equal(await fs.readFile(localStorage, 'utf8'), 'test-site-storage');
  assert.equal(await fs.readFile(path.join(outside, 'preserve'), 'utf8'), 'keep');
  const badTarget = path.join(store.dataDir, 'existing-directory'); await fs.mkdir(badTarget);
  await assert.rejects(store.writeJson(badTarget, { test: true }));
  assert.equal((await fs.readdir(store.dataDir)).filter(name => name.endsWith('.tmp')).length, 0);
});

test.after(async()=>{ await fs.rm(temporary,{recursive:true,force:true}); });
