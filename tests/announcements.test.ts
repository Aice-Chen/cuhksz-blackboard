import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-announcements-test-'));
process.env.BB_SYNC_HOME = temporary;
const { announcementDate, parseAnnouncements, announcementUrl, isCourseAnnouncementUrl } = await import('../src/announcement-parser.js');
const { listAnnouncements, getAnnouncement } = await import('../src/announcements.js');
const { Blackboard } = await import('../src/blackboard.js');
const { writeJson } = await import('../src/store.js');

// Synthetic text in the DOM structure observed on the live CUHKSZ site; no student/course data.
const row = (id: string, date: string, body = '<p>Read the <strong>schedule</strong>.</p>', title = 'Schedule') => `<li class="clearfix" id="${id}"><h3 class="item">${title}</h3><div class="details"><p><span>Posted on: ${date}</span></p><p></p><div class="vtbegenerated">${body}</div><p></p><p><a href="/webapps/blackboard/content/launchLink.jsp?ann_id=${id}&course_id=_1_1&mode=view">Course link</a></p></div><div class="announcementInfo"><p><span>Posted by:</span> Test Teacher</p><p><span>Posted to:</span> Test course</p></div></li>`;
const dated = 'Tuesday, November 3, 2026 4:12:01 PM CST';
const list = (items: string, next = '') => `<form id="announcementForm" method="post"><ul id="announcementList">${items}</ul></form>${next}`;

test('announcement parsing preserves paragraphs and linked content, deduplicates links and parses CST as China time', () => {
  const url = announcementUrl('https://bb.example.test', '_1_1');
  const body = '<p>First paragraph.</p><p>Second paragraph.<br>Another line.</p><a href="/bbcswebdav/slides.pdf">Slides</a><a href="/bbcswebdav/slides.pdf">Slides again</a><a href="https://example.org/reading">Reading</a><a href="javascript:alert(1)">Ignored action</a><script>secret-script</script>';
  const result = parseAnnouncements(list(row('_10_1', dated, body)), url, '_1_1');
  assert.equal(result.complete, true); assert.equal(result.announcements.length, 1);
  const a = result.announcements[0];
  assert.equal(a.id, '_1_1:_10_1'); assert.equal(a.author, 'Test Teacher');
  assert.equal(a.postedAt, '2026-11-03T16:12:01+08:00');
  assert.ok(a.body.includes('First paragraph.\nSecond paragraph.\nAnother line.'));
  assert.ok(a.body.includes('Course link')); assert.ok(!a.body.includes('Posted on')); assert.ok(!a.body.includes('secret-script'));
  assert.deepEqual(a.links.map(l => l.kind), ['attachment', 'external', 'course_content']);
  assert.equal(announcementDate('Monday, September 21, 2026 12:01:00 AM CST'), '2026-09-21T00:01:00+08:00');
  assert.equal(announcementDate('Monday, September 21, 2026 12:01:00 PM CST'), '2026-09-21T12:01:00+08:00');
  assert.equal(announcementDate('Monday, February 30, 2026 9:00:00 AM CST'), null);
  assert.equal(announcementDate('2026年11月3日 下午4:12:01 中国标准时间'), '2026-11-03T16:12:01+08:00');
  assert.equal(announcementDate('11/3/26 4:12'), null);
  assert.equal(parseAnnouncements(list(''), url, '_1_1').complete, true);
  assert.equal(parseAnnouncements('<html>Unexpected page</html>', url, '_1_1').recognized, false);
  assert.equal(parseAnnouncements(list('<li id="_11_1">Missing fields</li>'), url, '_1_1').complete, false);
  assert.equal(isCourseAnnouncementUrl(url.replace('viewChoice=2', 'viewChoice=1'), url, '_1_1'), false);
  assert.equal(isCourseAnnouncementUrl(url.replace('method=search', 'method=delete'), url, '_1_1'), false);
  assert.equal(isCourseAnnouncementUrl(url + '&course_id=_2_1', url, '_1_1'), false);
});

test('live HTTP traversal handles pagination, scope isolation, partial errors, concurrency, full detail and no persisted announcements', async () => {
  let mode = 'normal', active = 0, peak = 0;
  const visited: string[] = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/') { res.end('<input type="password">'); return; }
    if (url.pathname.startsWith('/webapps/portal/')) {
      res.end('<a href="/webapps/login/?action=logout">Logout</a>' + Array.from({ length: 5 }, (_, i) => `<a href="/webapps/blackboard/execute/launcher?type=Course&id=_${i + 1}_1">TEST${1000 + i}:Course</a>`).join('')); return;
    }
    visited.push(url.pathname + url.search);
    assert.equal(req.method, 'GET'); assert.equal(url.pathname, '/webapps/blackboard/execute/announcement');
    active++; peak = Math.max(peak, active);
    await new Promise(r => setTimeout(r, 30)); active--;
    const id = url.searchParams.get('course_id');
    if (mode === 'login') { res.end('<input type="password">'); return; }
    if (id === '_5_1') { res.writeHead(503); res.end('Unavailable'); return; }
    if (id === '_4_1') { res.end('<html>Structure changed</html>'); return; }
    if (id === '_3_1') { res.end(list('')); return; }
    if (id === '_2_1') { res.end(list(row('_20_1', 'Monday, September 21, 2026 9:00:00 AM CST'))); return; }
    const nextUrl = announcementUrl(`http://${req.headers.host}`, '_1_1') + '&startIndex=1';
    if (url.searchParams.has('startIndex')) {
      if (mode === 'page_error') { res.writeHead(500); res.end('Failure'); return; }
      res.end(list(row('_10_1', dated) + row('_11_1', 'Wednesday, November 4, 2026 9:00:00 AM CST'), mode === 'cycle' ? `<a rel="next" href="${nextUrl}">Next</a>` : '')); return;
    }
    const injected = `<a rel="next" href="${nextUrl.replace('course_id=_1_1', 'course_id=_2_1')}">Next</a><a href="https://other.example/private">External</a>`;
    res.end(list(row('_10_1', dated, injected), `<a rel="next" href="${nextUrl}">Next</a>`));
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await writeJson(path.join(temporary, 'config.json'), { baseUrl, downloadRoot: path.join(temporary, 'downloads'), courseDirectories: {}, browserChannel: 'msedge' });
    await writeJson(path.join(temporary, 'storage-state.json'), { cookies: [], origins: [] });
    const result = await listAnnouncements(undefined, 0, 2);
    assert.equal(result.complete, false); assert.equal(result.total, 3); assert.equal(result.nextOffset, 2);
    assert.deepEqual(result.courses.map(c => c.status), ['complete', 'complete', 'complete', 'failed', 'failed']);
    assert.equal(peak, 4); assert.equal(result.announcements[0].id, '_1_1:_11_1');
    assert.ok(result.courses[4].warnings[0].includes('503'));
    assert.ok(!('body' in result.announcements[0]));
    visited.length = 0;
    const detail = await getAnnouncement('TEST1000', '_1_1:_10_1');
    assert.equal(detail.announcement.author, 'Test Teacher'); assert.ok(detail.announcement.body.includes('External'));
    assert.ok(visited.every(v => new URL(v, baseUrl).searchParams.get('course_id') === '_1_1'));
    await assert.rejects(getAnnouncement('TEST1000', '_2_1:_20_1'), /不匹配/);
    await assert.rejects(getAnnouncement('TEST1000', '_99_1'), /未找到/);
    mode = 'page_error';
    const partial = await listAnnouncements('TEST1000');
    assert.equal(partial.total, 1); assert.equal(partial.complete, false); assert.equal(partial.courses[0].status, 'partial');
    mode = 'cycle'; assert.equal((await listAnnouncements('TEST1000')).complete, false);
    mode = 'login';
    const expired = await listAnnouncements('TEST1000');
    assert.equal(expired.complete, false); assert.equal(expired.courses[0].status, 'failed');
    assert.ok(expired.courses[0].warnings[0].includes('begin_login'));
    const client = await Blackboard.open();
    try {
      await assert.rejects(client.html(announcementUrl(baseUrl, '_1_1')), /Content/);
      await assert.rejects(client.announcementHtml(announcementUrl(baseUrl, '_2_1'), '_1_1'), /只允许/);
    } finally { await client.close(); }
    assert.deepEqual((await fs.readdir(temporary)).sort(), ['config.json', 'courses.json', 'login.json', 'storage-state.json']);
  } finally { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); }
});
test.after(async () => { assert.equal(path.dirname(temporary), os.tmpdir()); await fs.rm(temporary, { recursive: true, force: true }); });
