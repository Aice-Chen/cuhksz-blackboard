import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const entry = path.resolve(process.argv[2] || 'plugins/cuhksz-blackboard/dist/main.mjs');
const client = new Client({ name: 'bb-announcements-smoke', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp'], stderr: 'pipe' }));
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.ok(!result.isError, JSON.stringify(result.content));
  return result.structuredContent ?? JSON.parse(result.content.find(c => c.type === 'text').text);
}
try {
  const tools = (await client.listTools()).tools;
  for (const name of ['list_announcements', 'get_announcement']) assert.equal(tools.find(t => t.name === name)?.annotations?.readOnlyHint, true);
  const listing = await call('list_announcements', { limit: 200 });
  assert.equal(listing.complete, true, JSON.stringify(listing.courses));
  assert.equal(new Set(listing.announcements.map(a => a.id)).size, listing.announcements.length);
  for (const a of listing.announcements) assert.ok(a.postedAt?.endsWith('+08:00'), 'Unrecognized date: ' + a.postedAtRaw);
  const details = [];
  // Exercise one real detail per course; do not log bodies or embedded private links.
  for (const { course, count } of listing.courses) {
    const a = listing.announcements.find(a => a.courseId === course.id);
    if (!a) continue;
    const detail = await call('get_announcement', { course_id: course.id, announcement_id: a.id });
    assert.equal(detail.complete, true); assert.equal(detail.announcement.id, a.id);
    assert.ok(detail.announcement.body); assert.equal(detail.announcement.title, a.title);
    details.push({ course: course.code, count, detail: 'passed', links: detail.announcement.links.length });
  }
  console.log(JSON.stringify({ version: client.getServerVersion().version, complete: listing.complete, total: listing.total, courses: details }));
} finally { await client.close(); }
