import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { decodeDwr } from '../src/dwr.js';
import { assignmentUrl, isAssignmentView } from '../src/native.js';
import { errorMessage } from '../src/errors.js';

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-read-test-'));
process.env.BB_SYNC_HOME = path.join(temporary, 'state');
const { Blackboard } = await import('../src/blackboard.js');
const { parseCourseEntries, parseAssignment } = await import('../src/course-parser.js');
const { parseTodo, listTodo, listCourseEntries, getAssignment } = await import('../src/course-readers.js');
const { getResource, listResources } = await import('../src/api.js');
const store = await import('../src/store.js');
after(async () => {
  assert.ok(path.resolve(temporary).startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(temporary, { recursive: true, force: true });
});

const base = 'https://bb.example.test';
const course = { id: '_1_1', code: 'TEST1000', name: 'TEST1000 Example', url: base + '/webapps/blackboard/execute/launcher?type=Course&id=_1_1&url=' };
const viewUrl = assignmentUrl(base, course.id, '_20_1');
const longBody = '教师原文：截止日期请看群消息。'.repeat(40);
const attachment = '/bbcswebdav/pid-20-dt-content-rid-35_1/xid-35_1';
const upload = `<h1 id="pageTitleText">Upload Assignment: Assignment</h1><form action="?action=submit" method="post">
<input type="hidden" name="csrf" value="DO_NOT_RETURN"><div id="stepcontent1"><li id="metadata"><div class="metaSection">
<div class="metaLabel">Due Date</div><div class="metaField">Sunday, November 22, 2026<span>11:59 PM</span></div></div>
<div class="metaSection"><div class="metaLabel">Points Possible</div><div class="metaField">100</div></div></li>
<li id="instructions"><div class="field"><div class="vtbegenerated"><p>${longBody}</p><p>Teacher's text: 23:59:59</p></div><a href="${attachment}">Assignment.pdf</a></div></li></div>
<textarea>PRIVATE_DRAFT</textarea><button>Submit</button></form>`;

test('DWR decodes references and Date values without executing JavaScript', () => {
  const decoded = decodeDwr(`throw 'allowScriptTagRemoting is false.';
var s0=[];var s1={};s0[0]=s1;s1.title="Assignment";s1.dueDate=new Date(1795363140000);
dwr.engine._remoteHandleCallback('0','0',{notifications:s0,errorMessage:null});`);
  assert.equal(decoded.notifications[0].title, 'Assignment');
  assert.equal(decoded.notifications[0].dueDate.toISOString(), '2026-11-22T15:59:00.000Z');
  for (const code of [
    'globalThis.process.exit(1)', 'var s0={};s0.__proto__={};', 'var s0={constructor:1};',
    'var s0=(()=>{throw 1})();', 'var s0=new Function("return 1")();', 'var s0=[];s0[999999999]=1;',
    'dwr.engine._remoteHandleException("0","0",{});', 'var s0={get secret(){return 1}};',
  ]) assert.throws(() => decodeDwr(code));
  assert.throws(() => decodeDwr(`dwr.engine._remoteHandleCallback('0','0',{});dwr.engine._remoteHandleCallback('0','0',{});`));
});

test('assignment view allowlist excludes mutations, cross-course and duplicate parameters', () => {
  assert.ok(isAssignmentView(viewUrl, base, course.id, '_20_1'));
  for (const url of [viewUrl + '&action=submit', viewUrl + '&mode=view', viewUrl.replace('mode=view', 'mode=edit'),
    viewUrl.replace('_1_1', '_2_1'), viewUrl.replace('bb.example.test', 'other.test'), viewUrl.replace('group_id=', 'group_id=_99_1')]) {
    assert.equal(isAssignmentView(url, base, course.id, '_20_1'), false);
  }
  assert.throws(() => assignmentUrl(base, course.id, '_2_1:_20_1'));
});

test('assignment parser preserves full teacher text and separates native fields from prose and form controls', () => {
  const parsed = parseAssignment(upload, viewUrl, course.id);
  assert.equal(parsed.complete, true, parsed.warnings.join());
  assert.equal(parsed.view, 'upload'); assert.equal(parsed.title, 'Assignment');
  assert.equal(parsed.dueAt, '2026-11-22T23:59:00+08:00'); assert.equal(parsed.dueAtPrecision, 'minute');
  assert.ok(parsed.body.includes(longBody)); assert.ok(parsed.body.includes('23:59:59'));
  assert.equal(parsed.links.length, 1); assert.equal(parsed.links[0].url, base + attachment);
  assert.equal(parsed.submission.status, null);
  assert.ok(!JSON.stringify(parsed).includes('PRIVATE_DRAFT')); assert.ok(!JSON.stringify(parsed).includes('DO_NOT_RETURN'));
  assert.equal(parseAssignment('<h1>Unknown tool</h1>', viewUrl, course.id).complete, false);
  const dateUnknown = parseAssignment(upload.replace('Sunday, November 22, 2026', 'date unavailable'), viewUrl, course.id);
  assert.equal(dateUnknown.complete, false); assert.equal(dateUnknown.dueAt, null); assert.ok(dateUnknown.dueAtRaw);
});

test('submission history exposes only the displayed attempt and teacher files separately', () => {
  const html = `<h1 id="pageTitleText">Review Submission History: Lab report</h1><div id="inlineGrader">
<div id="instructionId"><p>原始说明</p></div><div id="assignmentInfo"><h3>Name</h3><p>Lab report</p><h3>Due Date</h3><p>November 3, 2026 11:59 PM</p><h3>Assignment Files</h3><ul><li><a href="${attachment}">Requirements.pdf</a></li></ul></div>
<span id="aggregateGrade_pointsPossible">/15</span><div id="currentAttempt_label"><span class="dateStamp">11/3/26 11:57 PM</span></div>
<ul id="currentAttempt_submissionList"><li><a class="attachment" href="#">Lab.pdf</a><a class="dwnldBtn" href="/webapps/assignment/download?course_id=_1_1&attempt_id=_90_1&file_id=_91_1&fileName=Lab.pdf">Download</a></li></ul></div>`;
  const p = parseAssignment(html, viewUrl, course.id);
  assert.equal(p.complete, true); assert.equal(p.view, 'submission_history');
  assert.equal(p.dueAt, '2026-11-03T23:59:00+08:00');
  assert.equal(p.links.length, 1); assert.equal(p.submission.files.length, 1);
  assert.equal(p.submission.attemptId, '_90_1'); assert.equal(p.submission.status, null);
  assert.equal(p.submission.scope, 'displayed_attempt');
});

test('course menus preserve arbitrary teacher labels and make unsupported entries explicit', () => {
  const html = `<ul id="courseMenuPalette_contents"><li id="paletteItem:_100_1"><a href="/webapps/blackboard/content/listContent.jsp?course_id=_1_1&content_id=_10_1">资料自己找</a></li>
<li id="paletteItem:_101_1"><a href="/webapps/blackboard/content/launchLink.jsp?course_id=_1_1&tool_id=_146_1">任意名称</a></li><li><a href="javascript:unknown()">Custom</a></li></ul>
<div id="module:_58_1"><h2>To Do</h2></div>`;
  const p = parseCourseEntries(`<nav aria-label="Course Menu"><a href="#">Collapse course navigation</a>${html}</nav>`, course);
  assert.equal(p.complete, true); assert.equal(p.entries[0].title, '资料自己找');
  assert.equal(p.entries.length, 3);
  assert.equal(p.entries[0].readTool, 'list_resources'); assert.equal(p.entries[1].support, 'entry_only');
  assert.equal(p.entries[2].type, 'unsupported'); assert.equal(p.modules[0].readTool, 'list_todo');
  assert.equal(parseCourseEntries('<h1>No menu</h1>', course).complete, false);
});

const nativeEvent = { title: 'Assignment', courseId: 1, courseContentId: 20, sourceId: '_50_1', sourceType: 'AS', eventType: 'DUE',
  recipientType: 'RECEIVER', seen: true, dataPending: false, dueDate: new Date('2026-11-22T15:59:00Z'), startDate: null, endDate: null, notificationIds: [123] };
test('To Do maps only native identifiers, retains native events, and does not infer completion', () => {
  const p = parseTodo({ notifications: [nativeEvent, {...nativeEvent, sourceType: 'TE', sourceId: '_51_1'}, {...nativeEvent, eventType:'OVERDUE'}] }, course, base);
  assert.equal(p.complete, true); assert.equal(p.items.length, 3);
  assert.equal(p.items[0].objectRef.id, '_1_1:_20_1'); assert.equal(p.items[0].seen, true);
  assert.equal(p.items[1].objectRef, null); assert.equal(p.items[2].group, 'overdue');
  assert.equal('completed' in p.items[0], false);
  assert.equal(parseTodo({ notifications: [] }, course, base).complete, true);
  assert.equal(parseTodo({}, course, base).complete, false);
  assert.equal(parseTodo({ notifications: [{...nativeEvent,courseId:2}] }, course, base).complete, false);
});

test('public network errors discard diagnostic headers', () => {
  const e = new Error('apiRequestContext.get: timeout\nCall log:\n - cookie: PRIVATE\n - authorization: PRIVATE');
  assert.equal(errorMessage(e), 'apiRequestContext.get: timeout');
  assert.ok(!errorMessage(new Error('cookie: PRIVATE')).includes('PRIVATE'));
});

test('four read APIs integrate with native HTTP, stable downloader IDs, caching and guarded redirects', async () => {
  let todoFailure = false, redirectAction = false, mutationHits = 0, todoCalls = 0;
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://local');
    if (u.searchParams.has('action') || req.method !== 'GET' && !u.pathname.endsWith('.dwr')) { mutationHits++; res.end('mutation'); return; }
    res.setHeader('content-type', 'text/html');
    if (u.pathname.includes('tabAction')) return void res.end('<a href="/webapps/blackboard/execute/launcher?type=Course&id=_1_1&url=">TEST1000 Example</a>');
    if (u.pathname.includes('launcher')) {
      res.setHeader('set-cookie', ['JSESSIONID=portal-secret; Path=/webapps/portal', 'JSESSIONID=course-secret; Path=/webapps/blackboard']);
      res.end('<ul id="courseMenuPalette_contents"><li id="paletteItem:_100_1"><a href="/webapps/blackboard/content/listContent.jsp?course_id=_1_1&content_id=_10_1">老师目录</a></li></ul><div id="module:_58_1"><h2>To Do</h2><div id="todoModule"></div></div><script src="/javascript/dwr/engine.js?v=test"></script>'); return;
    }
    if (u.pathname.endsWith('engine.js')) return void res.end('dwr.engine._origScriptSessionId="testtoken";');
    if (u.pathname.endsWith('.dwr')) {
      todoCalls++; let data = ''; for await (const chunk of req) data += chunk;
      assert.ok(data.includes('httpSessionId=course-secret\n')); assert.ok(data.includes('c0-methodName=getViewInfo\n'));
      if (todoFailure) { res.writeHead(503); res.end('unavailable'); return; }
      res.end(`throw 'allowScriptTagRemoting is false.';var s0=[];var s1={};s0[0]=s1;
s1.title="Assignment";s1.courseId=1;s1.courseContentId=20;s1.sourceId="_50_1";s1.sourceType="AS";s1.eventType="DUE";s1.recipientType="RECEIVER";s1.seen=false;s1.dueDate=new Date(1795363140000);
dwr.engine._remoteHandleCallback('0','0',{notifications:s0,errorMessage:null});`); return;
    }
    if (u.pathname.endsWith('listContent.jsp')) return void res.end(`<ul id="content_listContainer"><li id="contentListItem:_20_1"><h3><a href="/webapps/assignment/uploadAssignment?course_id=_1_1&content_id=_20_1&group_id=&mode=view">Assignment</a></h3><div class="details"><p>${longBody}</p><a href="${attachment}">Assignment.pdf</a></div></li></ul>`);
    if (u.pathname.endsWith('uploadAssignment')) {
      if (redirectAction) { res.writeHead(302, {location: '?course_id=_1_1&content_id=_20_1&action=submit'}); res.end(); return; }
      res.end(upload); return;
    }
    res.writeHead(404); res.end('unknown');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const liveBase = `http://127.0.0.1:${(server.address() as any).port}`;
  await store.writeJson(path.join(store.dataDir, 'config.json'), { baseUrl: liveBase, downloadRoot: path.join(temporary, 'downloads'), courseDirectories: {}, browserChannel: 'msedge' });
  await store.writeJson(path.join(store.dataDir, 'storage-state.json'), { cookies: [], origins: [] });
  try {
    const entries = await listCourseEntries('TEST1000'); assert.equal(entries.complete, true);
    const listing = await listResources('TEST1000'); assert.equal(listing.complete, true);
    const item = listing.resources.find(r => r.id === '_1_1:_20_1')!;
    assert.equal(item.objectRef!.id, item.id); assert.equal(item.description!.length, 300);
    const detail = await getResource('TEST1000', item.id, false);
    assert.equal(detail.cached, true); assert.ok(detail.resource.body!.includes(longBody));
    const todo = await listTodo(); assert.equal(todo.complete, true); assert.equal(todo.total, 1);
    assert.equal(todo.items[0].objectRef.id, item.objectRef!.id);
    const a = await getAssignment('TEST1000', todo.items[0].objectRef.id);
    assert.equal(a.complete, true); assert.equal(a.assignment.links[0].resourceId, detail.children.find(r => r.kind === 'file')!.id);
    assert.equal(a.assignment.links[0].resourceId, `${item.id}:attachment:${store.key(liveBase + attachment)}`);
    todoFailure = true; const failed = await listTodo('TEST1000'); assert.equal(failed.complete, false); assert.equal(failed.courses[0].status, 'failed');
    assert.equal(todoCalls, 2);
    redirectAction = true; await assert.rejects(() => getAssignment('TEST1000', item.id), /未支持的地址/);
    const b = await Blackboard.open();
    try { await assert.rejects(() => b.assignmentHtml(assignmentUrl(liveBase, '_1_1', '_20_1') + '&action=submit', '_1_1', '_20_1'), /只允许/); } finally { await b.close(); }
    assert.equal(mutationHits, 0);
    assert.deepEqual((await fs.readdir(store.dataDir)).sort(), ['attachment-secret.json','catalogs','config.json','courses.json','storage-state.json']);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
