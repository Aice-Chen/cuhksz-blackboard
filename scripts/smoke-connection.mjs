import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const execFileAsync = promisify(execFile);

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-panel-test-'));
const entry = path.resolve(process.argv[2] || 'plugins/cuhksz-blackboard/dist/main.mjs');
const client = new Client({ name: 'bb-connection-smoke', version: '1.0.0' });

try {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([, value]) => value !== undefined),
  );
  delete env.BB_RUNTIME_MODE;

  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry, 'mcp'],
      env: { ...env, BB_SYNC_HOME: temporary },
      stderr: 'pipe',
    }),
  );

  assert.equal(client.getServerVersion().version, '0.2.1');

  const tools = (await client.listTools()).tools;
  assert.equal(tools.some(t => t.name === 'finish_login'), false);

  const panel = tools.find(t => t.name === 'open_connection');
  assert.ok(panel);
  assert.deepEqual(panel._meta['openai/ui'].entrypoints, [{ type: 'global' }]);
  assert.equal(
    client.getServerCapabilities().experimental['openai/settings'].readTool,
    'settings_read',
  );

  const settings = await client.callTool({ name: 'settings_read', arguments: {} });
  assert.ok(!settings.isError);
  assert.equal(settings.structuredContent.layout[0].items[0].tool, 'open_connection');

  const update = await client.callTool({ name: 'settings_update', arguments: { set: {} } });
  assert.ok(!update.isError);
  assert.deepEqual(update.structuredContent, { values: {} });

  const resource = await client.readResource({ uri: panel._meta.ui.resourceUri });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(resource.contents[0].text.includes('Blackboard 账户连接'));
  assert.ok(!resource.contents[0].text.includes('/* APP_SCRIPT */'));

  for (const name of ['open_connection', 'login_progress', 'auth_status']) {
    const result = await client.callTool({ name, arguments: {} });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.equal(result.structuredContent, undefined);
    const payload = JSON.parse(result.content.find(c => c.type === 'text').text);
    assert.equal(payload.savedAt, null);
    if (name === 'auth_status') {
      assert.equal(payload.connection, 'not_connected');
      assert.equal(payload.mode, 'local');
      assert.equal(payload.healthState, 'reauth_required');
    }
  }

  // Direct CLI invocation of bundled dist/main.mjs must exit 0 with empty stderr
  // (never spuriously triggering bundled server.ts or push-session.ts isDirectExecution guards).
  const cliStatus = await execFileAsync(process.execPath, [entry, 'status'], {
    env: { ...env, BB_SYNC_HOME: temporary },
    timeout: 15_000,
  });
  assert.equal(cliStatus.stderr, '');
  const cliStatusJson = JSON.parse(cliStatus.stdout);
  assert.equal(cliStatusJson.connection, 'not_connected');

  console.log(
    JSON.stringify({
      version: client.getServerVersion().version,
      settings: 'passed',
      appResource: 'passed',
      connectionTools: 'passed',
      bundledCliStatus: 'passed',
    }),
  );
} finally {
  await client.close();
  assert.equal(path.dirname(temporary), os.tmpdir());
  await fs.rm(temporary, { recursive: true, force: true });
}
