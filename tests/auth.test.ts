import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-auth-test-'));
process.env.BB_SYNC_HOME = path.join(temporary, 'state');
const store = await import('../src/store.js');
const auth = await import('../src/auth.js');
const stateFile = path.join(store.dataDir, 'storage-state.json');

test('authenticated-page detection requires a real same-site logout link', () => {
  const base = 'https://bb.example.test';
  assert.ok(auth.isAuthenticatedPage('<a href="/webapps/login/?action=logout">退出</a>', base + '/portal', base));
  assert.equal(auth.isAuthenticatedPage('<script>var href="?action=logout";</script>', base, base), false);
  assert.equal(auth.isAuthenticatedPage('<a href="https://other.example/?action=logout">退出</a>', base, base), false);
  assert.equal(auth.isAuthenticatedPage('<input type="password"><a href="/?action=logout">退出</a>', base, base), false);
});

test('login automatically saves session cookies, reuses them in a fresh process, and preserves them on expiry or network failure', async () => {
  let mode = 'connected';
  const secret = 'fixture-session-value';
  const logout = '<a href="/webapps/login/?action=logout">退出</a>';
  const server = http.createServer((req, res) => {
    if (req.url === '/') {
      res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `bb_session=${secret}; Path=/; HttpOnly; SameSite=Lax` });
      res.end(`${logout}<script>localStorage.setItem('fixture', 'saved')</script>`); return;
    }
    if (mode === 'network') { req.socket.destroy(); return; }
    if (mode === 'server_error') { res.writeHead(503); res.end('Unavailable'); return; }
    if (mode === 'unknown') { res.end('<html>Changed markup</html>'); return; }
    if (mode === 'expired' || !req.headers.cookie?.includes(secret)) {
      res.writeHead(200, { 'content-type': 'text/html' }); res.end('<input type="password">'); return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(logout);
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
  try {
    await store.writeJson(path.join(store.dataDir, 'config.json'), { baseUrl, downloadRoot: path.join(temporary, 'downloads'), courseDirectories: {}, browserChannel: 'msedge' });
    assert.equal((await auth.authStatus()).connection, 'not_connected');
    await auth.loginWorker({ headless: true, timeoutMs: 5000, pollMs: 50 });
    const progress = await auth.loginProgress();
    assert.equal(progress.login.status, 'completed', JSON.stringify(progress));
    assert.ok(progress.savedAt);
    const saved = await fs.readFile(stateFile, 'utf8');
    assert.ok(saved.includes(secret));
    assert.equal((await auth.authStatus()).authenticated, true);
    assert.equal((await auth.beginLogin()).status, 'completed');
    const result = await promisify(execFile)(process.execPath, ['--import', 'tsx', path.resolve('src/cli.ts'), 'status'], { env: process.env });
    assert.equal(JSON.parse(result.stdout).authenticated, true);
    assert.ok(!result.stdout.includes(secret));
    assert.ok(!JSON.stringify(progress).includes(secret));
    for (const value of ['expired', 'server_error', 'unknown', 'network']) {
      mode = value;
      const status = await auth.authStatus({ recover: false });
      assert.equal(status.connection, value === 'expired' ? 'expired' : 'unavailable');
      assert.equal(await fs.readFile(stateFile, 'utf8'), saved);
    }
    // Read-only progress checks also identify a worker that died without writing a terminal state.
    await store.writeJson(path.join(store.dataDir, 'login.json'), { status: 'waiting', pid: 2147483647 });
    assert.equal((await auth.loginProgress()).login.status, 'failed');
  } finally {
    await new Promise<void>(r => server.close(() => r()));
    // The target is the exact isolated directory created by mkdtemp above.
    assert.equal(path.dirname(temporary), os.tmpdir());
    await fs.rm(temporary, { recursive: true, force: true });
  }
});
