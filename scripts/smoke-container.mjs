import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const imageTag = process.argv[2] || 'cuhksz-blackboard:test';
const containerName = `bb-mcp-smoke-${crypto.randomBytes(6).toString('hex')}`;

const inContainerProbeScript = `
(async () => {
  const base = 'http://127.0.0.1:8000';
  let healthOk = false;
  let lastError = '';

  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      const res = await fetch(base + '/health');
      const text = await res.text();
      if (res.status === 200 && text === 'ok') {
        healthOk = true;
        break;
      }
      lastError = 'HTTP ' + res.status + ' body=' + JSON.stringify(text);
    } catch (err) {
      lastError = String(err && err.message ? err.message : err);
    }
    await new Promise(r => setTimeout(r, 250));
  }

  if (!healthOk) {
    throw new Error('Health probe did not reach 200 ok: ' + lastError);
  }

  const unauthMcp = await fetch(base + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  if (unauthMcp.status !== 401) {
    throw new Error('Expected HTTP 401 from anonymous POST /mcp, got ' + unauthMcp.status);
  }
  const wwwAuth = unauthMcp.headers.get('www-authenticate') || '';
  if (!wwwAuth.includes('resource_metadata="https://blackboard.example.com/.well-known/oauth-protected-resource/mcp"')) {
    throw new Error('Missing expected resource_metadata in WWW-Authenticate: ' + wwwAuth);
  }

  const endpoints = [
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
  ];
  for (const pathname of endpoints) {
    const res = await fetch(base + pathname);
    if (res.status !== 200) {
      throw new Error('Expected HTTP 200 from ' + pathname + ', got ' + res.status);
    }
    const data = await res.json();
    const trimTrailingSlash = value => {
      const text = String(value || '');
      return text.endsWith('/') ? text.slice(0, -1) : text;
    };
    if (pathname.includes('oauth-authorization-server')) {
      if (trimTrailingSlash(data.issuer) !== 'https://blackboard.example.com') {
        throw new Error('Unexpected OAuth issuer: ' + data.issuer);
      }
    } else if (trimTrailingSlash(data.resource) !== 'https://blackboard.example.com/mcp') {
      throw new Error('Unexpected protected resource URL at ' + pathname + ': ' + data.resource);
    }
  }

  console.log(JSON.stringify({
    health: 'ok',
    anonymousMcp: 401,
    oauthMetadataEndpoints: endpoints.length,
  }));
})().catch(err => {
  console.error(err && err.stack ? err.stack : String(err));
  process.exit(1);
});
`;

try {
  execFileSync(
    'docker',
    [
      'run',
      '--detach',
      '--name',
      containerName,
      '--memory',
      '256m',
      '--cpus',
      '1',
      '--read-only',
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--tmpfs',
      '/tmp:rw,nosuid,nodev,size=64m',
      '--tmpfs',
      '/data:rw,nosuid,nodev,size=16m,uid=10001,gid=10001',
      '-e',
      'BB_SYNC_HOME=/data/state',
      '-e',
      'BASE_URL=https://blackboard.example.com',
      '-e',
      'ALLOWED_GITHUB_LOGIN=test-owner',
      '-e',
      'ALLOWED_GITHUB_ID=1',
      '-e',
      'GITHUB_CLIENT_ID=test-client',
      '-e',
      'GITHUB_CLIENT_SECRET=synthetic-only',
      '-e',
      `JWT_SIGNING_KEY=${crypto.randomBytes(32).toString('hex')}`,
      '-e',
      `STORAGE_ENCRYPTION_SECRET=${crypto.randomBytes(32).toString('hex')}`,
      '-e',
      `SESSION_PUSH_TOKEN=${crypto.randomBytes(24).toString('hex')}`,
      imageTag,
    ],
    { stdio: 'pipe', encoding: 'utf8' },
  );

  try {
    const probeOutput = execFileSync(
      'docker',
      ['exec', containerName, 'node', '-e', inContainerProbeScript],
      { stdio: 'pipe', encoding: 'utf8', timeout: 30_000 },
    ).trim();
    const parsed = JSON.parse(probeOutput);
    assert.equal(parsed.health, 'ok');
    assert.equal(parsed.anonymousMcp, 401);
    assert.equal(parsed.oauthMetadataEndpoints, 3);
    console.log(probeOutput);
  } catch (error) {
    let logs = '';
    try {
      logs = execFileSync('docker', ['logs', containerName], {
        stdio: 'pipe',
        encoding: 'utf8',
      });
    } catch {
      logs = '(unable to capture container logs)';
    }
    throw new Error(
      `Container smoke check failed for ${imageTag}.\n${error instanceof Error ? error.message : String(error)}\nContainer logs:\n${logs}`,
    );
  }

  const statsOutput = execFileSync(
    'docker',
    [
      'stats',
      '--no-stream',
      '--format',
      'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}\t{{.MemPerc}}',
      containerName,
    ],
    { stdio: 'pipe', encoding: 'utf8' },
  ).trim();
  console.log(statsOutput);
} finally {
  try {
    execFileSync('docker', ['rm', '--force', containerName], { stdio: 'pipe' });
  } catch {
    // Ignore cleanup errors if docker run failed before creating the container.
  }
}
