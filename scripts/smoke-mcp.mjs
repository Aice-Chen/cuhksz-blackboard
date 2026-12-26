import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';

const entry = path.resolve(process.argv[2] || 'plugins/cuhksz-blackboard/dist/main.mjs');
const client = new Client({ name: 'bb-smoke-test', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [entry, 'mcp'],
  stderr: 'pipe',
});

function parsePayload(result) {
  if (result.isError) {
    throw new Error(JSON.stringify(result.content));
  }
  return result.structuredContent ?? JSON.parse(result.content.find(c => c.type === 'text').text);
}

await client.connect(transport);
let jobId;
try {
  const tools = await client.listTools();
  console.log(JSON.stringify({ tools: tools.tools.map(t => t.name) }));

  const coursesPayload = parsePayload(
    await client.callTool({ name: 'list_courses', arguments: { refresh: true } }),
  );
  console.log(JSON.stringify({ courseCount: coursesPayload.courses.length }));

  const resourcesPayload = parsePayload(
    await client.callTool({
      name: 'list_resources',
      arguments: { course_id: 'CIE6053', refresh: true, limit: 3 },
    }),
  );
  console.log(
    JSON.stringify({
      resourceCount: resourcesPayload.total,
      nextOffset: resourcesPayload.nextOffset,
    }),
  );

  if (process.argv.includes('--download-probe')) {
    const fullPayload = parsePayload(
      await client.callTool({
        name: 'list_resources',
        arguments: { course_id: 'CIE6053', refresh: false, limit: 200 },
      }),
    );
    const probe = fullPayload.resources.find(
      r => r.kind === 'file' && r.name === 'Course outline',
    );
    if (!probe) {
      throw new Error('No known small probe file; skipped download test.');
    }
    const jobPayload = parsePayload(
      await client.callTool({
        name: 'download_resource',
        arguments: { course_id: 'CIE6053', resource_id: probe.id },
      }),
    );
    jobId = jobPayload.id;
  }
} finally {
  await client.close();
}

if (jobId) {
  // A fresh MCP process must be able to observe a job after the launching process exits.
  const observer = new Client({ name: 'bb-smoke-observer', version: '1.0.0' });
  await observer.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry, 'mcp'],
      stderr: 'pipe',
    }),
  );
  try {
    for (let i = 0; i < 30; i++) {
      await new Promise(r => setTimeout(r, 1000));
      const job = parsePayload(
        await observer.callTool({
          name: 'get_download_status',
          arguments: { job_id: jobId },
        }),
      );
      if (['completed', 'partial', 'failed'].includes(job.status)) {
        console.log(JSON.stringify({ jobId, status: job.status, counts: job.counts }));
        if (job.status !== 'completed') {
          throw new Error(JSON.stringify(job));
        }
        break;
      }
      if (i === 29) {
        throw new Error('Background download did not complete within 30 seconds.');
      }
    }
  } finally {
    await observer.close();
  }
}
