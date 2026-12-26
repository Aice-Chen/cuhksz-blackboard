import assert from 'node:assert/strict';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const entry = path.resolve(process.argv.slice(2).find(a => !a.startsWith('--')) || 'plugins/cuhksz-blackboard/dist/main.mjs');
const client = new Client({ name: 'bb-course-readers-smoke', version: '1.0.0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp'], stderr: 'pipe' }));
async function call(name, args = {}) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 120000 });
  if (result.isError) throw new Error(`${name}: ${result.content.filter(c => c.type === 'text').map(c => c.text).join(' ')}`);
  return result.structuredContent ?? JSON.parse(result.content.find(c => c.type === 'text').text);
}
try {
  const tools = (await client.listTools()).tools;
  for (const name of ['list_course_entries', 'get_resource', 'list_todo', 'get_assignment']) {
    assert.equal(tools.find(t => t.name === name)?.annotations?.readOnlyHint, true, name);
  }
  assert.equal(client.getServerVersion().version, '0.2.1');
  if (process.argv.includes('--tools-only')) {
    const cached = await call('list_courses', { refresh: false });
    console.log(JSON.stringify({ version: client.getServerVersion().version, discovery: 'passed', cachedCourseCount: cached.courses.length }));
  } else {
    const { courses: accessibleCourses } = await call('list_courses');
    const filter = process.argv.find(a => a.startsWith('--course='))?.slice('--course='.length);
    const courses = filter ? accessibleCourses.filter(c => filter.split(',').includes(c.code) || filter.split(',').includes(c.id)) : accessibleCourses;
    assert.ok(courses.length, 'No matching course');
    const todo = await call('list_todo');
    assert.equal(todo.complete, true, JSON.stringify(todo.courses.map(c => ({course:c.course.code,warnings:c.warnings}))));
    const rows = [];
    for (const course of courses) {
      const entries = await call('list_course_entries', { course_id: course.id });
      assert.equal(entries.complete, true, entries.warnings.join(' '));
      const resources = [];
      let offset = 0;
      do {
        const page = await call('list_resources', {course_id:course.id,refresh:offset === 0,offset,limit:200});
        assert.equal(page.complete, true, page.warnings.join(' '));
        resources.push(...page.resources); offset = page.nextOffset;
      } while (offset !== null);
      const refs = [...new Map(resources.filter(r => r.objectRef).map(r => [r.objectRef.id, r.objectRef])).values()];
      const details = [];
      for (const ref of refs) {
        const detail = await call('get_assignment', {course_id:course.id,assignment_id:ref.id});
        assert.equal(detail.complete, true, detail.warnings.join(' '));
        assert.equal(detail.assignment.id, ref.id);
        const content = await call('get_resource', {course_id:course.id,resource_id:resources.find(r => r.objectRef?.id === ref.id).id,refresh:false});
        assert.equal(content.resource.objectRef.id, ref.id);
        for (const link of detail.assignment.links.filter(l => l.resourceId)) {
          assert.equal(resources.find(r => r.id === link.resourceId)?.url, link.url);
        }
        details.push({view:detail.assignment.view,files:detail.assignment.links.filter(l=>l.type === 'file').length,submissionFiles:detail.assignment.submission.files.length});
      }
      for (const item of todo.items.filter(t => t.courseId === course.id && t.objectRef)) {
        // Real sampled courses expose these same assignments in Content.
        assert.ok(refs.find(r => r.id === item.objectRef.id), 'To Do / Content object reference mismatch');
      }
      rows.push({course:course.code,entries:entries.entries.length,modules:entries.modules.length,resources:resources.length,assignments:details});
      console.log(JSON.stringify({...rows.at(-1),status:'passed'}));
    }
    console.log(JSON.stringify({version:client.getServerVersion().version,complete:true,todo:todo.total,courses:rows}));
  }
} catch(e) { console.error(e.message.split(/\r?\n/)[0]); process.exitCode=1; }
finally { await client.close(); }
