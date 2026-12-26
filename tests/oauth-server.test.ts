import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { AddressInfo } from 'node:net';
import { z } from 'zod/v3';
import { decodeJwt } from 'jose';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { SessionState } from '../src/types.js';

const rootTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-oauth-server-test-'));
process.env.BB_SYNC_HOME = path.join(rootTemp, 'initial-home');

const store = await import('../src/store.js');
const { OwnerGitHubOAuthProvider } = await import('../src/oauth.js');
const {
  ROOT_BANNER_TEXT,
  runSessionHealthcheckPing,
  startHttpServer,
} = await import('../src/server.js');
const { pushLocalSession, validatePushServerUrl } = await import('../src/push-session.js');

after(async () => {
  delete process.env.STORAGE_ENCRYPTION_SECRET;
  delete process.env.JWT_SIGNING_KEY;
  delete process.env.GITHUB_CLIENT_ID;
  delete process.env.GITHUB_CLIENT_SECRET;
  delete process.env.SESSION_PUSH_TOKEN;
  delete process.env.BB_REMOTE_URL;
  delete process.env.BB_SESSION_PUSH_TOKEN;
  delete process.env.BB_RUNTIME_MODE;

  const resolved = path.resolve(rootTemp);
  assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(resolved, { recursive: true, force: true });
});

async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  store.getDataDir();
  try {
    return await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    store.getDataDir();
  }
}

function createPkcePair(): { verifier: string; challenge: string } {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return { verifier, challenge };
}

const FETCH_RESTRICTED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

async function listenFetchSafeLoopback(
  handler: http.RequestListener,
): Promise<{ server: http.Server; port: number }> {
  const discarded: http.Server[] = [];
  try {
    for (let i = 0; i < 5; i++) {
      const candidate = http.createServer(handler);
      await new Promise<void>(resolve => candidate.listen(0, '127.0.0.1', resolve));
      const port = (candidate.address() as AddressInfo).port;
      if (!FETCH_RESTRICTED_PORTS.has(port) && !(port >= 6000 && port <= 6063)) {
        return { server: candidate, port };
      }
      discarded.push(candidate);
    }
    throw new Error('Failed to bind non-restricted ephemeral port');
  } finally {
    await Promise.all(discarded.map(s => new Promise<void>(r => s.close(() => r()))));
  }
}

function createTestMcpServerFactory() {
  return () => {
    const mcp = new McpServer({ name: 'cuhksz-blackboard-test', version: '0.2.1' });
    mcp.registerTool(
      'echo_course_probe',
      {
        description: 'Stateless MCP test tool returning normalized course echo.',
        inputSchema: { course_code: z.string() },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      async ({ course_code }: { course_code: string }) => {
        const payload = { echoedCourse: course_code.toUpperCase(), stateless: true };
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
          structuredContent: payload,
        };
      },
    );
    return mcp;
  };
}

interface MockGitHubControl {
  baseUrl: string;
  currentUser: { id: number | string; login: string };
  issuedUpstreamTokens: string[];
  close: () => Promise<void>;
}

async function startMockGitHubServer(): Promise<MockGitHubControl> {
  const codeToToken = new Map<string, string>();
  const validTokens = new Set<string>();
  const control: MockGitHubControl = {
    baseUrl: '',
    currentUser: { id: 271051905, login: 'Aice-Chen' },
    issuedUpstreamTokens: [],
    close: async () => {},
  };

  const { server, port } = await listenFetchSafeLoopback((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');

    if (req.method === 'GET' && u.pathname === '/login/oauth/authorize') {
      const redirectUri = u.searchParams.get('redirect_uri') || '';
      const state = u.searchParams.get('state') || '';
      const upstreamCode = `gh_code_${crypto.randomUUID()}`;
      const upstreamToken = `gho_temp_secret_${crypto.randomUUID().replace(/-/g, '')}`;
      codeToToken.set(upstreamCode, upstreamToken);
      control.issuedUpstreamTokens.push(upstreamToken);

      const cb = new URL(redirectUri);
      cb.searchParams.set('code', upstreamCode);
      cb.searchParams.set('state', state);
      res.writeHead(302, { location: cb.href });
      res.end();
      return;
    }

    if (req.method === 'POST' && u.pathname === '/login/oauth/access_token') {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
        const code = params.get('code') || '';
        const token = codeToToken.get(code);
        codeToToken.delete(code);
        if (!token) {
          res.writeHead(400, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'bad_verification_code' }));
          return;
        }
        validTokens.add(token);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            access_token: token,
            token_type: 'bearer',
            scope: 'read:user',
          }),
        );
      });
      return;
    }

    if (req.method === 'GET' && u.pathname === '/user') {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!validTokens.has(token)) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: control.currentUser.id,
          login: control.currentUser.login,
        }),
      );
      return;
    }

    res.writeHead(404);
    res.end();
  });

  control.baseUrl = `http://127.0.0.1:${port}`;
  control.close = async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return control;
}

interface MockBlackboardControl {
  baseUrl: string;
  requestCount: number;
  validBbCookie: string;
  validSsoCookie: string;
  issuedRecoveryCookie: string;
  mode: 'ok' | 'unavailable';
  close: () => Promise<void>;
}

async function startMockBlackboardServer(): Promise<MockBlackboardControl> {
  const clientId = '00000000-0000-4000-8000-000000000099';
  const callbackPath = '/webapps/bb-SSOIntegrationOAuth2-BBLEARN/authValidate/getCode';
  const portalPath = '/webapps/portal/execute/tabs/tabAction';

  const control: MockBlackboardControl = {
    baseUrl: '',
    requestCount: 0,
    validBbCookie: 'valid_bb_session_token_v1',
    validSsoCookie: 'valid_adfs_msisauth_ticket_v1',
    issuedRecoveryCookie: 'recovered_bb_session_token_v2',
    mode: 'ok',
    close: async () => {},
  };

  const { server, port } = await listenFetchSafeLoopback((req, res) => {
    control.requestCount++;
    if (control.mode === 'unavailable') {
      res.writeHead(503, { 'content-type': 'text/plain' });
      res.end('Service Unavailable');
      return;
    }

    const u = new URL(req.url || '/', control.baseUrl);
    const cookieHeader = req.headers.cookie || '';
    const hasValidBb =
      cookieHeader.includes(`JSESSIONID=${control.validBbCookie}`) ||
      cookieHeader.includes(`JSESSIONID=${control.issuedRecoveryCookie}`);
    const hasValidSso = cookieHeader.includes(`MSISAuth=${control.validSsoCookie}`);

    if (u.pathname === '/adfs/oauth2/authorize') {
      if (hasValidSso) {
        res.writeHead(302, {
          location: callbackPath,
          'set-cookie': `MSISAuth=${control.validSsoCookie}; Path=/adfs; HttpOnly`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><body><form><input type="password" name="Password"></form></body></html>');
      return;
    }

    if (u.pathname === callbackPath) {
      res.writeHead(302, {
        location: '/webapps/portal/execute/defaultTab',
        'set-cookie': [
          `JSESSIONID=${control.issuedRecoveryCookie}; Path=/; HttpOnly`,
          `s_session_id=${control.issuedRecoveryCookie}; Path=/; HttpOnly`,
        ],
      });
      res.end();
      return;
    }

    if (u.pathname === '/webapps/portal/execute/defaultTab') {
      res.writeHead(302, { location: portalPath });
      res.end();
      return;
    }

    if (hasValidBb) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(
        '<html><body><a href="/webapps/login/?action=logout">Logout</a><div>Portal Ready</div></body></html>',
      );
      return;
    }

    const authorizeTarget = new URL('/adfs/oauth2/authorize', control.baseUrl);
    authorizeTarget.searchParams.set('response_type', 'code');
    authorizeTarget.searchParams.set('client_id', clientId);
    authorizeTarget.searchParams.set(
      'redirect_uri',
      new URL(callbackPath, control.baseUrl).href,
    );

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<html><body><form id="login"><input name="login" type="button" onclick="location.href='${authorizeTarget.href}'"></form><input type="password"></body></html>`,
    );
  });

  control.baseUrl = `http://127.0.0.1:${port}`;
  control.close = async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  };
  return control;
}

async function listAllFilesRecursive(dir: string): Promise<string[]> {
  const results: string[] = [];
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listAllFilesRecursive(full)));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

test('health probe, root banner, Host header allowlist, anonymous 401 resource_metadata, and dual RFC 9728 metadata paths', async () => {
  const home = path.join(rootTemp, 'discovery-home');
  const mockGh = await startMockGitHubServer();
  const mockBb = await startMockBlackboardServer();
  const requestLogs: { method: string; pathname: string; status: number }[] = [];

  await withEnv(
    {
      BB_SYNC_HOME: home,
      BB_RUNTIME_MODE: 'server',
      GITHUB_CLIENT_ID: 'gh-test-client-id',
      GITHUB_CLIENT_SECRET: 'gh-test-client-secret',
      JWT_SIGNING_KEY: '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      STORAGE_ENCRYPTION_SECRET: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      SESSION_PUSH_TOKEN: 'push-secret-token-alpha',
    },
    async () => {
      await store.writeJson(path.join(home, 'config.json'), {
        baseUrl: mockBb.baseUrl,
        downloadRoot: path.join(home, 'downloads'),
        courseDirectories: {},
        browserChannel: 'msedge',
      });

      const running = await startHttpServer({
        host: '127.0.0.1',
        port: 0,
        githubOAuthBaseUrl: mockGh.baseUrl,
        githubApiBaseUrl: mockGh.baseUrl,
        createMcpServer: createTestMcpServerFactory(),
        installSignalHandlers: false,
        onRequestLog: entry => requestLogs.push(entry),
      });

      try {
        // 1. GET /health strictly returns 200 text/plain 'ok', makes 0 Blackboard requests, and performs zero disk writes
        const dirStatBefore = await fs.stat(home);
        const filesBefore = await fs.readdir(home);
        const healthRes = await fetch(`${running.baseUrl}/health`);
        assert.equal(healthRes.status, 200);
        assert.match(healthRes.headers.get('content-type') || '', /^text\/plain\b/i);
        assert.equal(await healthRes.text(), 'ok');
        assert.equal(mockBb.requestCount, 0);
        const dirStatAfter = await fs.stat(home);
        const filesAfter = await fs.readdir(home);
        assert.deepEqual(filesAfter, filesBefore);
        assert.equal(dirStatAfter.mtimeMs, dirStatBefore.mtimeMs);

        // Docker internal Host: blackboard:8000 must also pass DNS rebinding check
        const dockerHostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: running.port,
              path: '/health',
              method: 'GET',
              headers: { Host: 'blackboard:8000' },
            },
            res => {
              res.resume();
              res.on('end', () => resolve(res.statusCode || 0));
            },
          );
          req.on('error', reject);
          req.end();
        });
        assert.equal(dockerHostStatus, 200);

        // Disallowed Host header must be rejected with 403
        const evilHostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port: running.port,
              path: '/health',
              method: 'GET',
              headers: { Host: 'evil.rebind.attacker.example' },
            },
            res => {
              res.resume();
              res.on('end', () => resolve(res.statusCode || 0));
            },
          );
          req.on('error', reject);
          req.end();
        });
        assert.equal(evilHostStatus, 403);

        // 2. GET / returns banner
        const rootRes = await fetch(`${running.baseUrl}/`);
        assert.equal(rootRes.status, 200);
        assert.equal(await rootRes.text(), ROOT_BANNER_TEXT);

        // 3. Anonymous POST /mcp returns 401 with WWW-Authenticate resource_metadata
        const unauthMcp = await fetch(`${running.baseUrl}/mcp`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
        });
        assert.equal(unauthMcp.status, 401);
        const wwwAuth = unauthMcp.headers.get('www-authenticate') || '';
        assert.ok(
          wwwAuth.includes(
            `resource_metadata="${running.baseUrl}/.well-known/oauth-protected-resource/mcp"`,
          ),
          `Unexpected WWW-Authenticate: ${wwwAuth}`,
        );

        // GET /mcp and DELETE /mcp return 405
        const getMcp = await fetch(`${running.baseUrl}/mcp`, { method: 'GET' });
        assert.equal(getMcp.status, 405);
        const delMcp = await fetch(`${running.baseUrl}/mcp`, { method: 'DELETE' });
        assert.equal(delMcp.status, 405);

        // 4. Dual Protected Resource Metadata endpoints both return 200 with CORS
        const prmRoot = await fetch(`${running.baseUrl}/.well-known/oauth-protected-resource`, {
          headers: { Origin: 'https://claude.ai' },
        });
        const prmSub = await fetch(`${running.baseUrl}/.well-known/oauth-protected-resource/mcp`, {
          headers: { Origin: 'https://chatgpt.com' },
        });
        assert.equal(prmRoot.status, 200);
        assert.equal(prmSub.status, 200);
        assert.equal(prmRoot.headers.get('access-control-allow-origin'), '*');
        assert.equal(prmSub.headers.get('access-control-allow-origin'), '*');

        const prmRootJson = await prmRoot.json();
        const prmSubJson = await prmSub.json();
        assert.deepEqual(prmRootJson, prmSubJson);
        assert.equal(prmRootJson.resource, `${running.baseUrl}/mcp`);

        const asMetaRes = await fetch(`${running.baseUrl}/.well-known/oauth-authorization-server`);
        assert.equal(asMetaRes.status, 200);
        const asMeta = await asMetaRes.json();
        assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
        assert.equal(asMeta.registration_endpoint, `${running.baseUrl}/register`);

        // 5. Safe request logging never includes query strings (like sensitive ?code=secret)
        await fetch(`${running.baseUrl}/auth/callback?code=SENSITIVE_CODE_VALUE&state=bad_state`);
        assert.ok(
          requestLogs.every(
            entry =>
              !entry.pathname.includes('?') && !entry.pathname.includes('SENSITIVE_CODE_VALUE'),
          ),
        );
      } finally {
        await running.close();
        await mockGh.close();
        await mockBb.close();
      }
    },
  );
});

test('DCR enforces redirect_uris policy (ChatGPT, Claude, Alma loopback), non-expiring client_secret, encrypted disk persistence, and orphan-only eviction', async () => {
  const home = path.join(rootTemp, 'dcr-home');
  const mockGh = await startMockGitHubServer();
  const encSecret = 'enc-secret-for-dcr-persistence-check-32b';

  await withEnv(
    {
      BB_SYNC_HOME: home,
      BB_RUNTIME_MODE: 'server',
      GITHUB_CLIENT_ID: 'gh-client-id',
      GITHUB_CLIENT_SECRET: 'gh-client-secret',
      JWT_SIGNING_KEY: 'jwt-signing-secret-for-dcr-test-at-least-32-bytes',
      STORAGE_ENCRYPTION_SECRET: encSecret,
    },
    async () => {
      const running = await startHttpServer({
        host: '127.0.0.1',
        port: 0,
        githubOAuthBaseUrl: mockGh.baseUrl,
        githubApiBaseUrl: mockGh.baseUrl,
        maxClients: 3,
        rateLimit: false,
        createMcpServer: createTestMcpServerFactory(),
        installSignalHandlers: false,
      });

      try {
        // Allowed redirect_uris: ChatGPT https, Claude https, Alma http://127.0.0.1:23002/callback
        const chatgptReg = await fetch(`${running.baseUrl}/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'ChatGPT Connector',
            redirect_uris: ['https://chatgpt.com/connector_platform_oauth_redirect'],
          }),
        });
        assert.equal(chatgptReg.status, 201);
        const chatgptClient = await chatgptReg.json();
        assert.ok(chatgptClient.client_id);
        assert.ok(chatgptClient.client_secret);
        assert.equal(chatgptClient.client_secret_expires_at, 0);

        const claudeReg = await fetch(`${running.baseUrl}/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Claude Web',
            redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
          }),
        });
        assert.equal(claudeReg.status, 201);
        const claudeClient = await claudeReg.json();
        assert.equal(claudeClient.client_secret_expires_at, 0);

        const almaReg = await fetch(`${running.baseUrl}/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Alma Local SSH Tunnel',
            redirect_uris: [
              'http://127.0.0.1:23002/callback',
              'http://localhost:23002/oauth/cb',
            ],
            token_endpoint_auth_method: 'none',
          }),
        });
        assert.equal(almaReg.status, 201);
        const almaClient = await almaReg.json();
        assert.equal(almaClient.token_endpoint_auth_method, 'none');
        assert.equal(almaClient.client_secret, undefined);

        // RFC 6749 §4.1.3: client with multiple redirect_uris MUST send matching redirect_uri at /token
        const multiUriPkce = createPkcePair();
        const multiAuthUrl = new URL('/authorize', running.baseUrl);
        multiAuthUrl.searchParams.set('response_type', 'code');
        multiAuthUrl.searchParams.set('client_id', almaClient.client_id);
        multiAuthUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:23002/callback');
        multiAuthUrl.searchParams.set('code_challenge', multiUriPkce.challenge);
        multiAuthUrl.searchParams.set('code_challenge_method', 'S256');
        const m1 = await fetch(multiAuthUrl.href, { redirect: 'manual' });
        const m2 = await fetch(m1.headers.get('location')!, { redirect: 'manual' });
        const m3 = await fetch(m2.headers.get('location')!, { redirect: 'manual' });
        assert.equal(m3.status, 302);
        const multiCode = new URL(m3.headers.get('location')!).searchParams.get('code')!;
        const omittedRedirectRes = await fetch(`${running.baseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: almaClient.client_id,
            code: multiCode,
            code_verifier: multiUriPkce.verifier,
            // redirect_uri intentionally omitted for multi-URI client -> must fail with 400 invalid_grant!
          }).toString(),
        });
        assert.equal(omittedRedirectRes.status, 400);

        // Reject non-loopback plaintext HTTP and unsafe URIs
        for (const badUri of [
          'http://evil.example/cb',
          'http://127.0.0.1.evil.example/cb',
          'http://192.168.1.10:8080/cb',
          'ftp://files.example/cb',
          'javascript:alert(1)',
          'https://chatgpt.com/cb#fragment',
          'https://user:pass@chatgpt.com/cb',
        ]) {
          const badRes = await fetch(`${running.baseUrl}/register`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ redirect_uris: [badUri] }),
          });
          assert.equal(badRes.status, 400, `Expected 400 for bad redirect_uri: ${badUri}`);
        }

        // Complete an OAuth flow for chatgptClient (registered FIRST) so it holds an active refresh token!
        const pkce = createPkcePair();
        const authUrl = new URL('/authorize', running.baseUrl);
        authUrl.searchParams.set('response_type', 'code');
        authUrl.searchParams.set('client_id', chatgptClient.client_id);
        authUrl.searchParams.set(
          'redirect_uri',
          'https://chatgpt.com/connector_platform_oauth_redirect',
        );
        authUrl.searchParams.set('code_challenge', pkce.challenge);
        authUrl.searchParams.set('code_challenge_method', 'S256');
        authUrl.searchParams.set('state', 'client-state-1');

        const step1 = await fetch(authUrl.href, { redirect: 'manual' });
        assert.equal(step1.status, 302);
        const step2 = await fetch(step1.headers.get('location')!, { redirect: 'manual' });
        assert.equal(step2.status, 302);
        const step3 = await fetch(step2.headers.get('location')!, { redirect: 'manual' });
        assert.equal(step3.status, 302);
        const returnedCode = new URL(step3.headers.get('location')!).searchParams.get('code')!;
        assert.ok(returnedCode);

        const tokRes = await fetch(`${running.baseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: chatgptClient.client_id,
            client_secret: chatgptClient.client_secret,
            code: returnedCode,
            code_verifier: pkce.verifier,
            redirect_uri: 'https://chatgpt.com/connector_platform_oauth_redirect',
          }).toString(),
        });
        assert.equal(tokRes.status, 200);

        // Now maxClients === 3 is full (chatgptClient [ACTIVE], claudeClient [ORPHAN], almaClient [ORPHAN]).
        // Registering a 4th client MUST evict claudeClient (earliest orphan), NOT chatgptClient!
        const fourthReg = await fetch(`${running.baseUrl}/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Fourth Client',
            redirect_uris: ['https://fourth.example/cb'],
          }),
        });
        assert.equal(fourthReg.status, 201);

        assert.ok(
          await running.oauthProvider.clientsStore.getClient(chatgptClient.client_id),
          'Active client with refresh token must NEVER be evicted by DCR',
        );
        assert.equal(
          await running.oauthProvider.clientsStore.getClient(claudeClient.client_id),
          undefined,
          'Earliest orphan client without active tokens must be evicted at capacity',
        );

        // Verify clients.json on disk is AES-256-GCM encrypted without plaintext secrets
        const rawClientsDisk = await fs.readFile(path.join(home, 'oauth', 'clients.json'), 'utf8');
        assert.ok(!rawClientsDisk.includes(chatgptClient.client_secret));
        const parsedClientsEnvelope = JSON.parse(rawClientsDisk);
        assert.equal(parsedClientsEnvelope.encrypted, true);
        assert.equal(parsedClientsEnvelope.v, 1);
      } finally {
        await running.close();
        await mockGh.close();
      }
    },
  );
});

test('PKCE S256 flow enforces dual GitHub whitelist (login + numeric id), default JWT aud, stateless /mcp tool call, and encrypted restart refresh', async () => {
  const home = path.join(rootTemp, 'pkce-restart-home');
  const mockGh = await startMockGitHubServer();
  const jwtKey = 'super-secret-jwt-hs256-key-for-restart-test-64-bytes-long-value';
  const encKey = 'super-secret-aes-256-gcm-key-for-restart-test-64-bytes-value!!';

  await withEnv(
    {
      BB_SYNC_HOME: home,
      BB_RUNTIME_MODE: 'server',
      GITHUB_CLIENT_ID: 'gh-oauth-app-id',
      GITHUB_CLIENT_SECRET: 'gh-oauth-app-secret',
      JWT_SIGNING_KEY: jwtKey,
      STORAGE_ENCRYPTION_SECRET: encKey,
      ALLOWED_GITHUB_LOGIN: 'Aice-Chen',
      ALLOWED_GITHUB_ID: '271051905',
    },
    async () => {
      let currentNowMs = Date.now();
      let running = await startHttpServer({
        host: '127.0.0.1',
        port: 0,
        githubOAuthBaseUrl: mockGh.baseUrl,
        githubApiBaseUrl: mockGh.baseUrl,
        rateLimit: false,
        now: () => currentNowMs,
        createMcpServer: createTestMcpServerFactory(),
        installSignalHandlers: false,
      });
      const fixedPort = running.port;
      const fixedBaseUrl = running.baseUrl;

      try {
        // Register Alma-style loopback client
        const regRes = await fetch(`${fixedBaseUrl}/register`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            client_name: 'Alma Client',
            redirect_uris: ['http://127.0.0.1:23002/callback'],
          }),
        });
        assert.equal(regRes.status, 201);
        const dcrClient = await regRes.json();

        async function runAuthorizeThroughGitHub(challenge: string): Promise<Response> {
          const authUrl = new URL('/authorize', fixedBaseUrl);
          authUrl.searchParams.set('response_type', 'code');
          authUrl.searchParams.set('client_id', dcrClient.client_id);
          authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:23002/callback');
          authUrl.searchParams.set('code_challenge', challenge);
          authUrl.searchParams.set('code_challenge_method', 'S256');
          authUrl.searchParams.set('state', 'st-123');
          // Intentionally omit RFC 8707 `resource` parameter to verify default aud binding!

          const toGh = await fetch(authUrl.href, { redirect: 'manual' });
          assert.equal(toGh.status, 302);
          const fromGh = await fetch(toGh.headers.get('location')!, { redirect: 'manual' });
          assert.equal(fromGh.status, 302);
          return fetch(fromGh.headers.get('location')!, { redirect: 'manual' });
        }

        // 1. Dual whitelist check A: SAME login ('Aice-Chen'), DIFFERENT numeric id ('999999999') -> REJECTED 403!
        mockGh.currentUser = { id: 999999999, login: 'Aice-Chen' };
        const sameLoginDiffId = await runAuthorizeThroughGitHub(createPkcePair().challenge);
        assert.equal(sameLoginDiffId.status, 403);
        assert.equal(sameLoginDiffId.headers.get('location'), null);

        // 2. Dual whitelist check B: SAME numeric id (271051905), DIFFERENT login ('imposter') -> REJECTED 403!
        mockGh.currentUser = { id: 271051905, login: 'imposter' };
        const sameIdDiffLogin = await runAuthorizeThroughGitHub(createPkcePair().challenge);
        assert.equal(sameIdDiffLogin.status, 403);
        assert.equal(sameIdDiffLogin.headers.get('location'), null);

        // 3. Dual whitelist check C: BOTH id and login differ -> REJECTED 403!
        mockGh.currentUser = { id: 424242, login: 'stranger' };
        const bothDiff = await runAuthorizeThroughGitHub(createPkcePair().challenge);
        assert.equal(bothDiff.status, 403);

        // 4. Genuine owner ('aice-chen' case-insensitive + 271051905) -> 302 with single-use code!
        mockGh.currentUser = { id: 271051905, login: 'aice-chen' };

        // First test failed PKCE burns single-use code
        const burnedPkce = createPkcePair();
        const burnedCb = await runAuthorizeThroughGitHub(burnedPkce.challenge);
        assert.equal(burnedCb.status, 302);
        const burnedCode = new URL(burnedCb.headers.get('location')!).searchParams.get('code')!;
        const wrongVerifierRes = await fetch(`${fixedBaseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: dcrClient.client_id,
            client_secret: dcrClient.client_secret,
            code: burnedCode,
            code_verifier: createPkcePair().verifier,
            redirect_uri: 'http://127.0.0.1:23002/callback',
          }).toString(),
        });
        assert.equal(wrongVerifierRes.status, 400);

        // Attempting to reuse burnedCode with the REAL verifier must now ALSO fail!
        const replayAfterBadPkce = await fetch(`${fixedBaseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: dcrClient.client_id,
            client_secret: dcrClient.client_secret,
            code: burnedCode,
            code_verifier: burnedPkce.verifier,
            redirect_uri: 'http://127.0.0.1:23002/callback',
          }).toString(),
        });
        assert.equal(replayAfterBadPkce.status, 400);

        // Now complete valid PKCE S256 exchange (also verifying RFC 6749 client_secret_basic support!)
        const validPkce = createPkcePair();
        const okCb = await runAuthorizeThroughGitHub(validPkce.challenge);
        assert.equal(okCb.status, 302);
        const cbLocation = new URL(okCb.headers.get('location')!);
        assert.equal(cbLocation.searchParams.get('state'), 'st-123');
        const authCode = cbLocation.searchParams.get('code')!;
        assert.ok(authCode);

        const basicCreds = Buffer.from(
          `${encodeURIComponent(dcrClient.client_id)}:${encodeURIComponent(dcrClient.client_secret)}`,
        ).toString('base64');
        const tokenRes = await fetch(`${fixedBaseUrl}/token`, {
          method: 'POST',
          headers: {
            authorization: `Basic ${basicCreds}`,
            'content-type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            code: authCode,
            code_verifier: validPkce.verifier,
            redirect_uri: 'http://127.0.0.1:23002/callback',
          }).toString(),
        });
        assert.equal(tokenRes.status, 200);
        const tokens1 = await tokenRes.json();
        assert.ok(tokens1.access_token);
        assert.ok(tokens1.refresh_token);

        // Replaying the consumed authCode must fail
        const replayUsedCode = await fetch(`${fixedBaseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: dcrClient.client_id,
            client_secret: dcrClient.client_secret,
            code: authCode,
            code_verifier: validPkce.verifier,
            redirect_uri: 'http://127.0.0.1:23002/callback',
          }).toString(),
        });
        assert.equal(replayUsedCode.status, 400);

        // Default JWT audience must equal `${fixedBaseUrl}/mcp` even without `resource` parameter!
        const decodedClaims = decodeJwt(tokens1.access_token);
        const aud = Array.isArray(decodedClaims.aud) ? decodedClaims.aud[0] : decodedClaims.aud;
        assert.equal(aud, `${fixedBaseUrl}/mcp`);
        assert.equal(decodedClaims.sub, '271051905');

        // Verify temporary GitHub upstream tokens & refresh token never exist in plaintext on disk
        const allFiles = await listAllFilesRecursive(home);
        assert.ok(allFiles.some(f => f.endsWith(path.join('oauth', 'tokens.json'))));
        for (const file of allFiles) {
          const content = await fs.readFile(file, 'utf8');
          for (const ghTok of mockGh.issuedUpstreamTokens) {
            assert.ok(!content.includes(ghTok), `Upstream GitHub token leaked to ${file}`);
          }
          assert.ok(!content.includes(tokens1.refresh_token), `Raw refresh token leaked to ${file}`);
        }

        // 5. Connect real MCP Client over stateless Streamable HTTP and invoke tool!
        const mcpClient1 = new Client({ name: 'test-mcp-client-1', version: '1.0.0' });
        const transport1 = new StreamableHTTPClientTransport(new URL('/mcp', fixedBaseUrl), {
          requestInit: {
            headers: { Authorization: `Bearer ${tokens1.access_token}` },
          },
        });
        await mcpClient1.connect(transport1);
        assert.equal(transport1.sessionId, undefined, 'Stateless transport must not issue sessionId');
        const toolList1 = await mcpClient1.listTools();
        assert.ok(toolList1.tools.some(t => t.name === 'echo_course_probe'));
        const toolCall1 = await mcpClient1.callTool({
          name: 'echo_course_probe',
          arguments: { course_code: 'cie6053' },
        });
        assert.equal(toolCall1.isError, undefined);
        assert.deepEqual(toolCall1.structuredContent, {
          echoedCourse: 'CIE6053',
          stateless: true,
        });
        await mcpClient1.close();

        // 6. Simulate container restart: shut down server 1 completely, start fresh server 2 on same port & BB_SYNC_HOME
        await running.close();
        running = await startHttpServer({
          host: '127.0.0.1',
          port: fixedPort,
          baseUrl: fixedBaseUrl,
          githubOAuthBaseUrl: mockGh.baseUrl,
          githubApiBaseUrl: mockGh.baseUrl,
          rateLimit: false,
          now: () => currentNowMs,
          createMcpServer: createTestMcpServerFactory(),
          installSignalHandlers: false,
        });

        // Concurrent Promise.all 3x refresh of the SAME refresh_token within the 30s grace window:
        // all 3 requests must return HTTP 200 with identical rotated OAuthTokens!
        const refreshBody = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: dcrClient.client_id,
          client_secret: dcrClient.client_secret,
          refresh_token: tokens1.refresh_token,
        }).toString();

        const [concRes1, concRes2, concRes3] = await Promise.all([
          fetch(`${fixedBaseUrl}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: refreshBody,
          }),
          fetch(`${fixedBaseUrl}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: refreshBody,
          }),
          fetch(`${fixedBaseUrl}/token`, {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: refreshBody,
          }),
        ]);
        assert.equal(concRes1.status, 200);
        assert.equal(concRes2.status, 200);
        assert.equal(concRes3.status, 200);

        const [tokens2, tokens2b, tokens2c] = await Promise.all([
          concRes1.json(),
          concRes2.json(),
          concRes3.json(),
        ]);
        assert.ok(tokens2.access_token);
        assert.ok(tokens2.refresh_token);
        assert.notEqual(tokens2.refresh_token, tokens1.refresh_token);
        assert.deepEqual(tokens2b, tokens2);
        assert.deepEqual(tokens2c, tokens2);

        // Advance clock past the 30s grace window -> replaying old refresh_token must strictly fail with 400!
        currentNowMs += 31_000;
        const oldRefreshReplay = await fetch(`${fixedBaseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: refreshBody,
        });
        assert.equal(oldRefreshReplay.status, 400);

        // Call /mcp on restarted server 2 with the refreshed JWT!
        const mcpClient2 = new Client({ name: 'test-mcp-client-2', version: '1.0.0' });
        const transport2 = new StreamableHTTPClientTransport(new URL('/mcp', fixedBaseUrl), {
          requestInit: {
            headers: { Authorization: `Bearer ${tokens2.access_token}` },
          },
        });
        await mcpClient2.connect(transport2);
        const toolCall2 = await mcpClient2.callTool({
          name: 'echo_course_probe',
          arguments: { course_code: 'cec5000' },
        });
        assert.deepEqual(toolCall2.structuredContent, {
          echoedCourse: 'CEC5000',
          stateless: true,
        });
        await mcpClient2.close();

        // Revoking a refresh token within the 30s grace window immediately purges its grace entry too
        const nextRefreshRes = await fetch(`${fixedBaseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: dcrClient.client_id,
            client_secret: dcrClient.client_secret,
            refresh_token: tokens2.refresh_token,
          }).toString(),
        });
        assert.equal(nextRefreshRes.status, 200);
        const tokens3 = await nextRefreshRes.json();

        // Still within 30s grace of tokens2 -> tokens3; revoke tokens3.refresh_token and verify tokens2.refresh_token grace replay is immediately rejected
        const revokeRefreshRes = await fetch(`${fixedBaseUrl}/revoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: dcrClient.client_id,
            client_secret: dcrClient.client_secret,
            token: tokens3.refresh_token,
          }).toString(),
        });
        assert.equal(revokeRefreshRes.status, 200);

        const graceAfterRevokeRes = await fetch(`${fixedBaseUrl}/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'refresh_token',
            client_id: dcrClient.client_id,
            client_secret: dcrClient.client_secret,
            refresh_token: tokens2.refresh_token,
          }).toString(),
        });
        assert.equal(graceAfterRevokeRes.status, 400);
      } finally {
        await running.close();
        await mockGh.close();
      }
    },
  );
});

test('POST /admin/session & pushLocalSession enforce auth, transport safety, encrypted storage, silent SSO recovery, and never overwrite valid sessions on failure', async () => {
  const serverHome = path.join(rootTemp, 'admin-server-home');
  const localHome = path.join(rootTemp, 'local-client-home');
  const mockGh = await startMockGitHubServer();
  const mockBb = await startMockBlackboardServer();
  const pushToken = 'session-push-secret-token-256bit-value';
  const encSecret = 'server-aes-256-gcm-encryption-secret-key';

  // 1. Transport guard: pushLocalSession strictly rejects non-loopback plaintext http://
  assert.throws(
    () => validatePushServerUrl('http://blackboard.aicechen.date'),
    /拒绝通过非环回明文 HTTP/,
  );
  assert.throws(
    () => validatePushServerUrl('http://198.46.221.83:8000'),
    /拒绝通过非环回明文 HTTP/,
  );
  assert.equal(
    validatePushServerUrl('https://blackboard.aicechen.date').origin,
    'https://blackboard.aicechen.date',
  );
  assert.equal(
    validatePushServerUrl('http://127.0.0.1:18000').origin,
    'http://127.0.0.1:18000',
  );

  await withEnv(
    {
      BB_SYNC_HOME: serverHome,
      BB_RUNTIME_MODE: 'server',
      GITHUB_CLIENT_ID: 'gh-id',
      GITHUB_CLIENT_SECRET: 'gh-secret',
      JWT_SIGNING_KEY: 'jwt-key-for-admin-session-test-32bytes!',
      STORAGE_ENCRYPTION_SECRET: encSecret,
      SESSION_PUSH_TOKEN: pushToken,
    },
    async () => {
      await store.writeJson(path.join(serverHome, 'config.json'), {
        baseUrl: mockBb.baseUrl,
        downloadRoot: path.join(serverHome, 'downloads'),
        courseDirectories: {},
        browserChannel: 'msedge',
      });

      const running = await startHttpServer({
        host: '127.0.0.1',
        port: 0,
        githubOAuthBaseUrl: mockGh.baseUrl,
        githubApiBaseUrl: mockGh.baseUrl,
        maxSessionPayloadBytes: 8 * 1024,
        createMcpServer: createTestMcpServerFactory(),
        installSignalHandlers: false,
      });

      try {
        // 2. Auth enforcement on /admin/session & /admin/session/status
        const noAuthRes = await fetch(`${running.baseUrl}/admin/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ cookies: [], origins: [] }),
        });
        assert.equal(noAuthRes.status, 401);

        const wrongTokenRes = await fetch(`${running.baseUrl}/admin/session/status`, {
          headers: { authorization: 'Bearer wrong-push-token' },
        });
        assert.equal(wrongTokenRes.status, 401);

        // Oversized body check -> 413
        const hugePayload = {
          cookies: [
            {
              name: 'JSESSIONID',
              value: 'x'.repeat(12_000),
              domain: '127.0.0.1',
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
          ],
          origins: [],
        };
        const tooLargeRes = await fetch(`${running.baseUrl}/admin/session`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${pushToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify(hugePayload),
        });
        assert.equal(tooLargeRes.status, 413);

        // 3. Prepare local machine session (with irrelevant third-party cookie that must be stripped)
        const localStateFile = path.join(localHome, 'storage-state.json');
        const localSession: SessionState = {
          cookies: [
            {
              name: 'JSESSIONID',
              value: mockBb.validBbCookie,
              domain: '127.0.0.1',
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
            {
              name: 'unrelated_tracker',
              value: 'should_never_be_pushed',
              domain: 'ads.example.com',
              path: '/',
              expires: -1,
              httpOnly: false,
              secure: true,
              sameSite: 'None',
            },
          ],
          origins: [],
        };
        await store.writeJson(localStateFile, localSession);

        await assert.rejects(
          pushLocalSession({
            serverUrl: 'http://evil.public.example:8000',
            token: pushToken,
            stateFile: localStateFile,
            blackboardBaseUrl: mockBb.baseUrl,
          }),
          /拒绝通过非环回明文 HTTP/,
        );

        // 4. Push valid session over loopback tunnel -> verified in memory & AES-256-GCM encrypted on disk!
        const pushRes1 = await pushLocalSession({
          serverUrl: running.baseUrl,
          token: pushToken,
          stateFile: localStateFile,
          blackboardBaseUrl: mockBb.baseUrl,
        });
        assert.equal(pushRes1.ok, true);
        assert.equal(pushRes1.remoteAuthenticated, true);
        assert.equal(pushRes1.recovered, false);
        assert.equal(pushRes1.recoveryMethod, 'direct');
        assert.equal(pushRes1.encrypted, true);
        assert.equal(pushRes1.cookieCount, 1);
        assert.deepEqual(pushRes1.cookieDomains, { '127.0.0.1': 1 });
        assert.ok(!JSON.stringify(pushRes1).includes(mockBb.validBbCookie));

        const serverStatePath = path.join(serverHome, 'storage-state.json');
        const serverLoginPath = path.join(serverHome, 'login.json');
        const rawEncryptedBefore = await fs.readFile(serverStatePath, 'utf8');
        const rawLoginBefore = await fs.readFile(serverLoginPath, 'utf8');
        assert.ok(!rawEncryptedBefore.includes(mockBb.validBbCookie));
        assert.ok(!rawEncryptedBefore.includes('should_never_be_pushed'));
        assert.equal(JSON.parse(rawEncryptedBefore).encrypted, true);

        // 5. Pushing an INVALID / EXPIRED school session MUST fail with 422 AND leave existing valid session & login.json untouched!
        const invalidPush = await fetch(`${running.baseUrl}/admin/session`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${pushToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            cookies: [
              {
                name: 'JSESSIONID',
                value: 'dead_expired_cookie',
                domain: '127.0.0.1',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: false,
                sameSite: 'Lax',
              },
            ],
            origins: [],
          }),
        });
        assert.equal(invalidPush.status, 422);

        const rawEncryptedAfterFailedPush = await fs.readFile(serverStatePath, 'utf8');
        const rawLoginAfterFailedPush = await fs.readFile(serverLoginPath, 'utf8');
        assert.equal(
          rawEncryptedAfterFailedPush,
          rawEncryptedBefore,
          'Failed session push must NEVER overwrite existing valid encrypted session on disk',
        );
        assert.equal(
          rawLoginAfterFailedPush,
          rawLoginBefore,
          'Failed session push must NEVER modify login.json or trigger 60s throttle cooldown',
        );

        const statusStillHealthy = await fetch(`${running.baseUrl}/admin/session/status`, {
          headers: { authorization: `Bearer ${pushToken}` },
        });
        assert.equal(statusStillHealthy.status, 200);
        const statusJson = await statusStillHealthy.json();
        assert.equal(statusJson.authenticated, true);
        assert.equal(statusJson.healthState, 'healthy');
        assert.equal(statusJson.encrypted, true);

        // 6. Push a session with expired BB JSESSIONID + valid ADFS MSISAuth -> silent HTTP SSO recovery!
        const ssoOnlyLocalFile = path.join(localHome, 'sso-recoverable-state.json');
        await store.writeJson(ssoOnlyLocalFile, {
          cookies: [
            {
              name: 'JSESSIONID',
              value: 'expired_short_lived_bb_cookie',
              domain: '127.0.0.1',
              path: '/',
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
            {
              name: 'MSISAuth',
              value: mockBb.validSsoCookie,
              domain: '127.0.0.1',
              path: '/adfs',
              expires: Math.floor(Date.now() / 1000) + 86400 * 30,
              httpOnly: true,
              secure: false,
              sameSite: 'Lax',
            },
          ],
          origins: [],
        } satisfies SessionState);

        const pushRecovered = await pushLocalSession({
          serverUrl: running.baseUrl,
          token: pushToken,
          stateFile: ssoOnlyLocalFile,
          blackboardBaseUrl: mockBb.baseUrl,
        });
        assert.equal(pushRecovered.ok, true);
        assert.equal(pushRecovered.recovered, true);
        assert.equal(pushRecovered.recoveryMethod, 'http');

        const decryptedServerState = await store.readSessionState<SessionState>(
          { cookies: [], origins: [] },
          serverStatePath,
        );
        assert.ok(
          decryptedServerState.cookies.some(
            c => c.name === 'JSESSIONID' && c.value === mockBb.issuedRecoveryCookie,
          ),
        );

        // 7. Also verify Owner OAuth JWT is accepted on GET /admin/session/status
        const ownerJwt = await (running.oauthProvider as any).signAccessToken({
          clientId: 'admin-check-client',
          scopes: ['read:user'],
          audience: `${running.baseUrl}/mcp`,
          githubId: '271051905',
          githubLogin: 'Aice-Chen',
          nowSec: Math.floor(Date.now() / 1000),
        });
        const jwtAdminStatus = await fetch(`${running.baseUrl}/admin/session/status`, {
          headers: { authorization: `Bearer ${ownerJwt}` },
        });
        assert.equal(jwtAdminStatus.status, 200);
        assert.equal((await jwtAdminStatus.json()).authenticated, true);
      } finally {
        await running.close();
        await mockGh.close();
        await mockBb.close();
      }
    },
  );
});

test('runSessionHealthcheckPing distinguishes healthy, reauth_required (/fail), and degraded_upstream (no false alarm), and standalone server.mjs runs without node_modules', async () => {
  const hcHits: string[] = [];
  const { server: hcServer, port: hcPort } = await listenFetchSafeLoopback((req, res) => {
    hcHits.push(req.url || '/');
    res.writeHead(200);
    res.end('OK');
  });
  const hcBase = `http://127.0.0.1:${hcPort}/ping/uuid-1`;

  try {
    assert.equal(
      await runSessionHealthcheckPing(hcBase, async () => ({ healthState: 'healthy' })),
      'healthy',
    );
    assert.deepEqual(hcHits, ['/ping/uuid-1']);

    assert.equal(
      await runSessionHealthcheckPing(hcBase, async () => ({ healthState: 'degraded_upstream' })),
      'degraded_upstream',
    );
    assert.deepEqual(
      hcHits,
      ['/ping/uuid-1'],
      'degraded_upstream must not trigger /fail false alarm',
    );

    assert.equal(
      await runSessionHealthcheckPing(hcBase, async () => ({ healthState: 'reauth_required' })),
      'reauth_required',
    );
    assert.deepEqual(hcHits, ['/ping/uuid-1', '/ping/uuid-1/fail']);
  } finally {
    hcServer.closeAllConnections();
    await new Promise<void>(resolve => hcServer.close(() => resolve()));
  }

  // Verify standalone Playwright-free bundle runs cleanly from an isolated os.tmpdir() directory with zero node_modules
  const bundleSource = path.resolve('build/server/server.mjs');
  const existsAlready = Boolean(await fs.stat(bundleSource).catch(() => null));
  if (!existsAlready) {
    await new Promise<void>((resolve, reject) => {
      const proc = spawn(process.execPath, [path.resolve('scripts/bundle.mjs'), '--server-only'], {
        stdio: 'ignore',
      });
      proc.on('error', reject);
      proc.on('exit', code =>
        code === 0 ? resolve() : reject(new Error(`bundle exited ${code}`)),
      );
    });
  }

  const isolatedRuntimeDir = path.join(rootTemp, 'isolated-docker-like-runtime');
  const isolatedDataDir = path.join(isolatedRuntimeDir, 'data');
  await fs.mkdir(isolatedRuntimeDir, { recursive: true });
  const isolatedServerMjs = path.join(isolatedRuntimeDir, 'server.mjs');
  await fs.copyFile(bundleSource, isolatedServerMjs);

  const child = spawn(process.execPath, [isolatedServerMjs], {
    cwd: isolatedRuntimeDir,
    env: {
      ...process.env,
      BB_RUNTIME_MODE: 'server',
      BB_SYNC_HOME: isolatedDataDir,
      HOST: '127.0.0.1',
      PORT: '0',
      GITHUB_CLIENT_ID: 'isolated-gh-id',
      GITHUB_CLIENT_SECRET: 'isolated-gh-secret',
      JWT_SIGNING_KEY: 'isolated-jwt-signing-secret-key-32bytes',
      STORAGE_ENCRYPTION_SECRET: 'isolated-storage-encryption-secret-32b',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    const startedInfo = await new Promise<{ port: number; baseUrl: string }>((resolve, reject) => {
      let stdoutBuf = '';
      let stderrBuf = '';
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for isolated server.mjs startup. stderr=${stderrBuf}`));
      }, 10_000);

      child.stdout.on('data', (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const line = stdoutBuf.split(/\r?\n/).find(l => l.trim().startsWith('{'));
        if (line) {
          clearTimeout(timer);
          resolve(JSON.parse(line));
        }
      });
      child.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString('utf8');
      });
      child.once('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Isolated server.mjs exited early (${code}): ${stderrBuf}`));
      });
    });

    const health = await fetch(`${startedInfo.baseUrl}/health`);
    assert.equal(health.status, 200);
    assert.equal(await health.text(), 'ok');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>(resolve => {
      child.once('exit', () => resolve());
      setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 3_000).unref();
    });
  }
});
