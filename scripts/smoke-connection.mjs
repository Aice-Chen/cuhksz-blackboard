import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-panel-test-'));
const entry = path.resolve(process.argv[2] || 'plugins/cuhksz-blackboard/dist/main.mjs');
const client = new Client({ name: 'bb-connection-smoke', version: '1.0.0' });
try {
  const env = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry, 'mcp'], env: { ...env, BB_SYNC_HOME: temporary }, stderr: 'pipe' }));
  const tools = (await client.listTools()).tools;
  const panel = tools.find(t => t.name === 'open_connection');
  assert.ok(panel);
  assert.deepEqual(panel._meta['openai/ui'].entrypoints, [{ type: 'global' }]);
  assert.equal(client.getServerCapabilities().experimental['openai/settings'].readTool, 'settings_read');
  const settings = await client.callTool({ name: 'settings_read', arguments: {} });
  assert.ok(!settings.isError);
  assert.equal(settings.structuredContent.layout[0].items[0].tool, 'open_connection');
  const update = await client.callTool({ name: 'settings_update', arguments: { set: {} } });
  assert.ok(!update.isError);
  const resource = await client.readResource({ uri: panel._meta.ui.resourceUri });
  assert.equal(resource.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(resource.contents[0].text.includes('Blackboard 账户连接'));
  assert.ok(!resource.contents[0].text.includes('/* APP_SCRIPT */'));
  for (const name of ['open_connection', 'login_progress', 'auth_status']) {
    const result = await client.callTool({ name, arguments: {} });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.equal(result.structuredContent.savedAt, null);
    if (name === 'auth_status') assert.equal(result.structuredContent.connection, 'not_connected');
  }
  console.log(JSON.stringify({ version: client.getServerVersion().version, settings: 'passed', appResource: 'passed', connectionTools: 'passed' }));
} finally {
  await client.close();
  assert.equal(path.dirname(temporary), os.tmpdir());
  await fs.rm(temporary, { recursive: true, force: true });
}
