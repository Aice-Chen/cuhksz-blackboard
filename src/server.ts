import fs from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { z } from 'zod/v3';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { metadataHandler } from '@modelcontextprotocol/sdk/server/auth/handlers/metadata.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import type { OAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/shared/auth.js';
import {
  OwnerGitHubOAuthProvider,
  comparableResourceUrl,
  normalizeBaseUrl,
  type OwnerGitHubOAuthOptions,
} from './oauth.js';
import {
  bootId,
  cleanupStaleRuntime,
  config,
  getDataDir,
  readSessionStateWithMeta,
  writeJson,
  writeSessionState,
} from './store.js';
import { withSerial } from './concurrency.js';
import { CookieJarHttpClient } from './http.js';
import {
  getLoginFile,
  getStateFile,
  relevantState,
  restoreWithHttp,
  sessionLock,
  verifySession,
} from './session.js';
import { authStatus } from './auth.js';
import { listCourses, listResources, getResource } from './api.js';
import { listCourseEntries, listTodo, getAssignment } from './course-readers.js';
import { listAnnouncements, getAnnouncement } from './announcements.js';
import { abortAllInProcessJobs, waitForInProcessJobs } from './jobs.js';
import { errorMessage } from './errors.js';
import type { AuthHealthState, SessionState, StoredCookie, StoredOrigin } from './types.js';

export const DEFAULT_SERVER_HOST = '0.0.0.0';
export const DEFAULT_SERVER_PORT = 8000;
export const DEFAULT_MAX_SESSION_PAYLOAD_BYTES = 64 * 1024;
export const DEFAULT_HEALTHCHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const ROOT_BANNER_TEXT =
  'CUHKSZ Blackboard MCP. Connect using /mcp with GitHub OAuth.';

export interface HttpServerAppOptions extends OwnerGitHubOAuthOptions {
  createMcpServer?: () => McpServer;
  oauthProvider?: OwnerGitHubOAuthProvider;
  host?: string;
  allowedHosts?: string[];
  sessionPushToken?: string;
  maxSessionPayloadBytes?: number;
  rateLimit?: false;
  onRequestLog?: (entry: SafeRequestLogEntry) => void;
}

export interface SafeRequestLogEntry {
  method: string;
  pathname: string;
  status: number;
  durationMs: number;
}

export interface StartHttpServerOptions extends HttpServerAppOptions {
  port?: number;
  hcBbSessionUrl?: string;
  healthcheckIntervalMs?: number;
  installSignalHandlers?: boolean;
}

export interface RunningHttpServer {
  app: ReturnType<typeof createMcpExpressApp>;
  server: http.Server;
  host: string;
  port: number;
  baseUrl: string;
  oauthProvider: OwnerGitHubOAuthProvider;
  close: () => Promise<void>;
}

function createDefaultReadOnlyMcpServer(): McpServer {
  const server = new McpServer({ name: 'cuhksz-blackboard', version: '0.1.8' });

  function tool(
    name: string,
    description: string,
    schema: z.ZodRawShape,
    action: (args: any) => Promise<any>,
  ) {
    server.registerTool(
      name,
      {
        description,
        inputSchema: schema,
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
      },
      async (args: any) => {
        try {
          const value = await action(args);
          return {
            content: [{ type: 'text' as const, text: JSON.stringify(value) }],
            structuredContent: value,
          };
        } catch (error) {
          return {
            isError: true,
            content: [{ type: 'text' as const, text: errorMessage(error) }],
          };
        }
      },
    );
  }

  tool(
    'auth_status',
    '检查 CUHKSZ Blackboard 会话；过期时复用已保存的学校 SSO 状态通过 HTTP 自动恢复。',
    {},
    () => authStatus(),
  );
  tool(
    'list_courses',
    '列出当前账号可访问的 CUHKSZ Blackboard 课程。',
    { refresh: z.boolean().default(true) },
    a => listCourses(a.refresh),
  );
  tool(
    'list_course_entries',
    '实时读取课程原生菜单和首页模块。',
    { course_id: z.string() },
    a => listCourseEntries(a.course_id),
  );
  tool(
    'list_announcements',
    '实时查看某门课或全部课程公告摘要。',
    {
      course_id: z.string().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(50),
    },
    a => listAnnouncements(a.course_id, a.offset, a.limit),
  );
  tool(
    'get_announcement',
    '读取指定课程公告完整正文、发布者、时间及附件/链接。',
    { course_id: z.string(), announcement_id: z.string() },
    a => getAnnouncement(a.course_id, a.announcement_id),
  );
  tool(
    'list_resources',
    '递归扫描课程 Content，不含通知。',
    {
      course_id: z.string(),
      refresh: z.boolean().default(true),
      parent_id: z.string().optional(),
      offset: z.number().int().min(0).default(0),
      limit: z.number().int().min(1).max(200).default(100),
    },
    a => listResources(a.course_id, a.refresh, a.parent_id, a.offset, a.limit),
  );
  tool(
    'get_resource',
    '读取 Content 条目的完整文字、直属子项和原生对象引用。',
    {
      course_id: z.string(),
      resource_id: z.string(),
      refresh: z.boolean().default(true),
    },
    a => getResource(a.course_id, a.resource_id, a.refresh),
  );
  tool(
    'list_todo',
    '实时读取一门课或全部课程的原生 To Do DUE/OVERDUE 事件及对象引用。',
    { course_id: z.string().optional() },
    a => listTodo(a.course_id),
  );
  tool(
    'get_assignment',
    '只读作业查看页：说明全文、系统截止时间、原生字段、附件、当前可见提交记录。',
    { course_id: z.string(), assignment_id: z.string() },
    a => getAssignment(a.course_id, a.assignment_id),
  );

  return server;
}

export function buildAllowedHosts(baseUrl: string, extraHosts?: readonly string[]): string[] {
  const baseHost = new URL(baseUrl).hostname.toLowerCase();
  const envRaw = process.env.ALLOWED_HOSTS ?? '';
  const envHosts = envRaw
    .split(/[,;\s]+/)
    .map(item => item.trim().toLowerCase())
    .filter(Boolean);

  const combined = new Set<string>([
    baseHost,
    'blackboard',
    '127.0.0.1',
    'localhost',
    '[::1]',
    ...envHosts,
    ...(extraHosts ?? []).map(item => item.trim().toLowerCase()).filter(Boolean),
  ]);
  return [...combined];
}

function timingSafeTokenMatch(candidate: string, configuredSecret: string): boolean {
  if (!configuredSecret || !candidate) {
    return false;
  }
  const candBuf = Buffer.from(candidate, 'utf8');
  const secBuf = Buffer.from(configuredSecret, 'utf8');
  const candMac = crypto.createHmac('sha256', 'bb-session-push-token-compare').update(candBuf).digest();
  const secMac = crypto.createHmac('sha256', 'bb-session-push-token-compare').update(secBuf).digest();
  return crypto.timingSafeEqual(candMac, secMac) && candBuf.length === secBuf.length;
}

function extractBearerToken(authorizationHeader: unknown): string | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const trimmed = authorizationHeader.trim();
  const spaceIdx = trimmed.indexOf(' ');
  if (spaceIdx <= 0) {
    return null;
  }
  const scheme = trimmed.slice(0, spaceIdx).toLowerCase();
  const token = trimmed.slice(spaceIdx + 1).trim();
  if (scheme !== 'bearer' || !token || /\s/.test(token)) {
    return null;
  }
  return token;
}

function decodeBasicClientAuth(
  authorizationHeader: unknown,
): { clientId: string; clientSecret: string } | null {
  if (typeof authorizationHeader !== 'string') {
    return null;
  }
  const match = authorizationHeader.trim().match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  if (!match) {
    return null;
  }
  try {
    const decoded = Buffer.from(match[1], 'base64').toString('utf8');
    const colonIndex = decoded.indexOf(':');
    if (colonIndex <= 0) {
      return null;
    }
    const rawId = decoded.slice(0, colonIndex);
    const rawSecret = decoded.slice(colonIndex + 1);
    const safeDecode = (s: string) => {
      try {
        return decodeURIComponent(s.replace(/\+/g, '%20'));
      } catch {
        return s;
      }
    };
    return {
      clientId: safeDecode(rawId),
      clientSecret: safeDecode(rawSecret),
    };
  } catch {
    return null;
  }
}

async function checkDataDirWritable(): Promise<void> {
  const dir = getDataDir();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const probeFile = path.join(dir, `.health.${bootId}.${crypto.randomUUID()}.tmp`);
  const handle = await fs.open(probeFile, 'wx', 0o600);
  try {
    await handle.close();
  } finally {
    await fs.unlink(probeFile).catch(() => {});
  }
}

async function checkDataDirAccessibleRuntime(): Promise<void> {
  const dir = getDataDir();
  try {
    await fs.access(dir, fsConstants.R_OK | fsConstants.W_OK);
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      // Only create & probe once if createHttpApp() was mounted standalone before directory creation.
      await checkDataDirWritable();
      return;
    }
    throw error;
  }
}

function summarizeCookieDomains(state: SessionState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const cookie of state.cookies) {
    const domain = cookie.domain.replace(/^\./, '').toLowerCase();
    counts[domain] = (counts[domain] ?? 0) + 1;
  }
  return counts;
}

function parseIncomingSessionState(body: unknown): SessionState | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return null;
  }
  const record = body as Record<string, unknown>;
  if (record.encrypted === true || !Array.isArray(record.cookies)) {
    return null;
  }
  if (record.cookies.length > 256) {
    return null;
  }

  const cookies: StoredCookie[] = [];
  for (const item of record.cookies) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return null;
    }
    const c = item as Record<string, unknown>;
    if (
      typeof c.name !== 'string' ||
      !c.name.trim() ||
      typeof c.value !== 'string' ||
      typeof c.domain !== 'string' ||
      !c.domain.trim()
    ) {
      return null;
    }
    const sameSiteRaw = typeof c.sameSite === 'string' ? c.sameSite.toLowerCase() : 'lax';
    const sameSite: 'Strict' | 'Lax' | 'None' =
      sameSiteRaw === 'strict' ? 'Strict' : sameSiteRaw === 'none' ? 'None' : 'Lax';
    const expires =
      typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : -1;

    cookies.push({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/',
      expires,
      httpOnly: Boolean(c.httpOnly),
      secure: Boolean(c.secure),
      sameSite,
      ...(typeof c.partitionKey === 'string' ? { partitionKey: c.partitionKey } : {}),
    });
  }

  const origins: StoredOrigin[] = [];
  if (record.origins !== undefined) {
    if (!Array.isArray(record.origins) || record.origins.length > 64) {
      return null;
    }
    for (const item of record.origins) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        return null;
      }
      const o = item as Record<string, unknown>;
      if (typeof o.origin !== 'string' || !URL.canParse(o.origin)) {
        return null;
      }
      const localStorageEntries = Array.isArray(o.localStorage)
        ? o.localStorage
            .filter(
              (entry): entry is { name: string; value: string } =>
                Boolean(entry) &&
                typeof entry === 'object' &&
                typeof (entry as any).name === 'string' &&
                typeof (entry as any).value === 'string',
            )
            .map(entry => ({ name: entry.name, value: entry.value }))
        : [];
      origins.push({
        origin: o.origin,
        localStorage: localStorageEntries,
      });
    }
  }

  return { cookies, origins };
}

export async function runSessionHealthcheckPing(
  hcUrl: string,
  statusFn: () => Promise<{ healthState: AuthHealthState }> = () => authStatus(),
): Promise<'healthy' | 'reauth_required' | 'degraded_upstream' | 'skipped'> {
  const trimmed = hcUrl.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return 'skipped';
  }
  const status = await statusFn();
  if (status.healthState === 'healthy') {
    await fetch(trimmed, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
    return 'healthy';
  }
  if (status.healthState === 'reauth_required') {
    await fetch(`${trimmed}/fail`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    }).catch(() => {});
    return 'reauth_required';
  }
  // On degraded_upstream (network jitter / Blackboard outage), never false-alarm /fail.
  return 'degraded_upstream';
}

export function createHttpApp(options: HttpServerAppOptions = {}) {
  const oauthProvider = options.oauthProvider ?? new OwnerGitHubOAuthProvider(options);
  const baseUrl = oauthProvider.baseUrl;
  const issuerUrl = oauthProvider.issuerUrl;
  const resourceServerUrl = oauthProvider.mcpResourceUrl;
  const host = options.host ?? process.env.HOST ?? DEFAULT_SERVER_HOST;
  const allowedHosts = buildAllowedHosts(baseUrl, options.allowedHosts);
  const createMcpServer = options.createMcpServer ?? createDefaultReadOnlyMcpServer;
  const maxSessionPayloadBytes =
    options.maxSessionPayloadBytes ?? DEFAULT_MAX_SESSION_PAYLOAD_BYTES;

  const app = createMcpExpressApp({ host, allowedHosts });
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  if (options.onRequestLog) {
    const logFn = options.onRequestLog;
    app.use((req: any, res: any, next: () => void) => {
      const started = Date.now();
      // Strictly record pathname only — never log raw req.url / req.originalUrl / query strings!
      const safePathname = typeof req.path === 'string' ? req.path : '/';
      res.on('finish', () => {
        logFn({
          method: String(req.method || 'GET'),
          pathname: safePathname,
          status: Number(res.statusCode || 0),
          durationMs: Date.now() - started,
        });
      });
      next();
    });
  }

  // Anonymous health probe: zero-write R_OK | W_OK directory check without touching Blackboard.
  app.get('/health', async (_req: any, res: any) => {
    res.set('Cache-Control', 'no-store');
    res.set('Content-Type', 'text/plain; charset=utf-8');
    try {
      await checkDataDirAccessibleRuntime();
      res.status(200).send('ok');
    } catch {
      res.status(503).send('error');
    }
  });

  // Anonymous root banner
  app.get('/', (_req: any, res: any) => {
    res.set('Content-Type', 'text/plain; charset=utf-8');
    res.status(200).send(ROOT_BANNER_TEXT);
  });

  // Optional RFC 6749 client_secret_basic bridge for /token and /revoke so clients sending
  // Authorization: Basic <base64(id:secret)> work alongside client_secret_post and none.
  const basicClientAuthBridge = (req: any, res: any, next: () => void) => {
    if (req.method !== 'POST') {
      next();
      return;
    }
    const basic = decodeBasicClientAuth(req.headers?.authorization);
    if (!basic) {
      next();
      return;
    }
    const contentType = String(req.headers?.['content-type'] ?? '').toLowerCase();
    if (!contentType.includes('application/x-www-form-urlencoded')) {
      next();
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const maxBytes = 16 * 1024;
    let aborted = false;

    req.on('data', (chunk: Buffer) => {
      if (aborted) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        aborted = true;
        res.status(413).json({
          error: 'invalid_request',
          error_description: 'Token request payload exceeds maximum size.',
        });
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', () => {
      if (!aborted && !res.headersSent) {
        aborted = true;
        res.status(400).json({
          error: 'invalid_request',
          error_description: 'Failed to read token request payload.',
        });
      }
    });
    req.on('end', () => {
      if (aborted) {
        return;
      }
      const rawForm = Buffer.concat(chunks).toString('utf8');
      const params = new URLSearchParams(rawForm);
      const parsedBody: Record<string, string> = {};
      for (const [k, v] of params.entries()) {
        parsedBody[k] = v;
      }
      if (parsedBody.client_id === undefined && parsedBody.client_secret === undefined) {
        parsedBody.client_id = basic.clientId;
        parsedBody.client_secret = basic.clientSecret;
      }
      req.body = parsedBody;
      next();
    });
  };

  app.use('/token', basicClientAuthBridge);
  app.use('/revoke', basicClientAuthBridge);

  // Standard MCP OAuth 2.1 router (/authorize, /token, /register, /revoke,
  // /.well-known/oauth-authorization-server, /.well-known/oauth-protected-resource/mcp)
  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl,
      resourceServerUrl,
      scopesSupported: ['read:user'],
      resourceName: 'CUHKSZ Blackboard MCP',
      clientRegistrationOptions: {
        clientSecretExpirySeconds: 0,
        ...(options.rateLimit === false ? { rateLimit: false } : {}),
      },
      ...(options.rateLimit === false
        ? {
            authorizationOptions: { rateLimit: false },
            tokenOptions: { rateLimit: false },
            revocationOptions: { rateLimit: false },
          }
        : {}),
    }),
  );

  // Also mount identical Protected Resource Metadata at root /.well-known/oauth-protected-resource
  // (with CORS headers via SDK metadataHandler) for clients probing root vs path-suffixed RFC 9728 URLs.
  const oauthMetadata = createOAuthMetadata({
    provider: oauthProvider,
    issuerUrl,
    scopesSupported: ['read:user'],
  });
  const protectedResourceMetadata: OAuthProtectedResourceMetadata = {
    resource: resourceServerUrl.href,
    authorization_servers: [oauthMetadata.issuer],
    scopes_supported: ['read:user'],
    resource_name: 'CUHKSZ Blackboard MCP',
  };
  app.use('/.well-known/oauth-protected-resource', metadataHandler(protectedResourceMetadata));

  // GitHub OAuth callback
  app.get('/auth/callback', async (req: any, res: any) => {
    await oauthProvider.handleGitHubCallback(req, res);
  });

  // Stateless Streamable HTTP MCP endpoint
  const mcpBearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
    expectedResource: resourceServerUrl,
  });

  app.post('/mcp', mcpBearerAuth, async (req: any, res: any) => {
    const mcpServer = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    let cleaned = false;
    const cleanup = async () => {
      if (cleaned) {
        return;
      }
      cleaned = true;
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    };

    res.on('close', () => {
      void cleanup();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      await cleanup();
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal MCP server error.' },
          id: null,
        });
      }
    }
  });

  const methodNotAllowedMcp = (_req: any, res: any) => {
    res
      .status(405)
      .set('Allow', 'POST')
      .json({
        jsonrpc: '2.0',
        error: {
          code: -32000,
          message: 'Method not allowed; stateless MCP endpoint accepts POST only.',
        },
        id: null,
      });
  };
  app.get('/mcp', methodNotAllowedMcp);
  app.delete('/mcp', methodNotAllowedMcp);

  // Admin session endpoints authenticated by SESSION_PUSH_TOKEN (timing-safe) OR valid Owner OAuth JWT
  const requireAdminAuth = async (req: any, res: any, next: () => void) => {
    res.set('Cache-Control', 'no-store');
    const bearer = extractBearerToken(req.headers?.authorization);
    if (!bearer) {
      res.status(401).json({
        error: 'unauthorized',
        error_description: 'Missing Bearer authentication token.',
      });
      return;
    }

    const configuredPushToken = (
      options.sessionPushToken ??
      process.env.SESSION_PUSH_TOKEN ??
      ''
    ).trim();
    if (configuredPushToken && timingSafeTokenMatch(bearer, configuredPushToken)) {
      next();
      return;
    }

    try {
      const authInfo = await oauthProvider.verifyAccessToken(bearer);
      const nowSec = Date.now() / 1000;
      if (
        typeof authInfo.expiresAt === 'number' &&
        authInfo.expiresAt >= nowSec &&
        authInfo.resource &&
        comparableResourceUrl(authInfo.resource) === comparableResourceUrl(resourceServerUrl)
      ) {
        req.auth = authInfo;
        next();
        return;
      }
    } catch {
      // Fall through to 401 below
    }

    res.status(401).json({
      error: 'unauthorized',
      error_description: 'Invalid or expired authentication token.',
    });
  };

  app.get('/admin/session/status', requireAdminAuth, async (req: any, res: any) => {
    const recover = req.query?.recover !== 'false';
    const status = await authStatus({ recover });
    const meta = await readSessionStateWithMeta<SessionState>(
      { cookies: [], origins: [] },
      getStateFile(),
    ).catch(() => ({
      state: { cookies: [], origins: [] } as SessionState,
      encrypted: false,
      exists: false,
    }));

    res.status(200).json({
      connection: status.connection,
      authenticated: status.authenticated,
      healthState: status.healthState,
      savedAt: status.savedAt,
      site: status.site,
      encrypted: meta.encrypted,
      hasSavedState: meta.exists,
      cookieCount: meta.state.cookies.length,
      cookieDomains: summarizeCookieDomains(meta.state),
      originCount: meta.state.origins.length,
      recoveryAttempted: Boolean((status as any).recoveryAttempted),
      message: status.message,
    });
  });

  app.post('/admin/session', requireAdminAuth, async (req: any, res: any) => {
    const contentLengthHeader = Number(req.headers?.['content-length'] ?? 0);
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > maxSessionPayloadBytes) {
      res.status(413).json({
        ok: false,
        error: 'payload_too_large',
        message: '会话请求体超出允许的最大大小。',
      });
      return;
    }

    const serializedLength = Buffer.byteLength(JSON.stringify(req.body ?? ''), 'utf8');
    if (serializedLength > maxSessionPayloadBytes) {
      res.status(413).json({
        ok: false,
        error: 'payload_too_large',
        message: '会话请求体超出允许的最大大小。',
      });
      return;
    }

    if (!process.env.STORAGE_ENCRYPTION_SECRET?.trim()) {
      res.status(500).json({
        ok: false,
        error: 'encryption_not_configured',
        message: '服务端未配置 STORAGE_ENCRYPTION_SECRET，拒绝写入未加密会话文件。',
      });
      return;
    }

    const incoming = parseIncomingSessionState(req.body);
    if (!incoming) {
      res.status(400).json({
        ok: false,
        error: 'invalid_payload',
        message: '会话数据格式无效，应为包含 cookies 数组的 StorageState JSON。',
      });
      return;
    }

    const cfg = await config();
    const filtered = relevantState(incoming, cfg.baseUrl);
    if (filtered.cookies.length === 0) {
      res.status(422).json({
        ok: false,
        authenticated: false,
        error: 'no_relevant_cookies',
        message: '未包含当前 Blackboard 或学校 SSO 域的有效 Cookie，已保留现有会话。',
      });
      return;
    }

    // Isolated in-memory verification before touching disk!
    let verifiedState: SessionState | null = null;
    let recovered = false;
    let failureConnection: 'expired' | 'unavailable' = 'expired';
    let failureMessage = '学校会话已失效且无法通过 HTTP SSO 静默恢复，已保留服务器现有会话。';

    const isolatedHttp = new CookieJarHttpClient({ storageState: filtered });
    try {
      const direct = await verifySession(isolatedHttp, cfg.baseUrl);
      if (direct.authenticated) {
        verifiedState = relevantState(await isolatedHttp.storageState(), cfg.baseUrl);
      } else {
        const host = new URL(cfg.baseUrl).hostname.toLowerCase();
        const seed: SessionState = {
          ...filtered,
          cookies: filtered.cookies.filter(
            c =>
              !(
                c.domain.replace(/^\./, '').toLowerCase() === host &&
                (c.name === 'JSESSIONID' || c.name === 's_session_id')
              ),
          ),
        };
        const restored = await restoreWithHttp(cfg.baseUrl, seed);
        if (restored.authenticated && restored.state) {
          verifiedState = relevantState(restored.state, cfg.baseUrl);
          recovered = true;
        } else {
          failureConnection = restored.connection === 'unavailable' ? 'unavailable' : 'expired';
          failureMessage = restored.message || direct.message || failureMessage;
        }
      }
    } finally {
      await isolatedHttp.dispose();
    }

    if (!verifiedState) {
      res.status(failureConnection === 'unavailable' ? 502 : 422).json({
        ok: false,
        authenticated: false,
        connection: failureConnection,
        error:
          failureConnection === 'unavailable' ? 'upstream_unavailable' : 'invalid_school_session',
        message: failureMessage,
      });
      return;
    }

    const syncedAt = new Date().toISOString();
    // Match recoverSession -> saveSession lock hierarchy ('login' -> 'session-save' -> 'session-state')
    // so an in-flight background recovery cannot overwrite login.json with stale interaction_required.
    const releaseLogin = await sessionLock('login', 15_000);
    try {
      await withSerial('session-save', async () => {
        const releaseState = await sessionLock('session-state', 10_000);
        try {
          await writeSessionState(verifiedState, getStateFile());
          await writeJson(getLoginFile(), {
            status: 'completed',
            finishedAt: syncedAt,
            message: recovered
              ? '已接收推送会话并通过学校 SSO HTTP 流程恢复验证。'
              : '已接收并验证学校登录会话。',
            ...(recovered
              ? { recovery: { attemptedAt: syncedAt, outcome: 'restored', method: 'http' } }
              : {}),
          });
        } finally {
          await releaseState();
        }
      });
    } finally {
      await releaseLogin();
    }

    res.status(200).json({
      ok: true,
      authenticated: true,
      connection: 'connected',
      healthState: 'healthy',
      recovered,
      recoveryMethod: recovered ? 'http' : 'direct',
      encrypted: true,
      savedAt: syncedAt,
      cookieCount: verifiedState.cookies.length,
      cookieDomains: summarizeCookieDomains(verifiedState),
      originCount: verifiedState.origins.length,
    });
  });

  // Safe JSON error handler — never echoes stack traces, raw URLs, headers, or request payloads
  app.use((err: any, _req: any, res: any, _next: any) => {
    if (res.headersSent) {
      return;
    }
    if (err?.status === 413 || err?.type === 'entity.too.large') {
      res.status(413).json({
        error: 'payload_too_large',
        message: 'Request body exceeds maximum allowed size.',
      });
      return;
    }
    if (err?.status === 400 || err instanceof SyntaxError) {
      res.status(400).json({
        error: 'invalid_json',
        message: 'Malformed JSON request body.',
      });
      return;
    }
    res.status(500).json({
      error: 'server_error',
      message: 'Internal Server Error',
    });
  });

  return app;
}

// WHATWG Fetch Standard bad ports above 1024 that Node/undici fetch() refuses to connect to
const FETCH_RESTRICTED_PORTS = new Set([
  1719, 1720, 1723, 2049, 3659, 4045, 5060, 5061, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

function isFetchRestrictedPort(port: number): boolean {
  return FETCH_RESTRICTED_PORTS.has(port) || (port >= 6000 && port <= 6063);
}

async function bindHttpServer(host: string, requestedPort: number): Promise<http.Server> {
  const discarded: http.Server[] = [];
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = http.createServer();
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          candidate.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          candidate.off('error', onError);
          resolve();
        };
        candidate.once('error', onError);
        candidate.once('listening', onListening);
        candidate.listen(requestedPort, host);
      });
      const assignedPort = (candidate.address() as AddressInfo).port;
      if (requestedPort !== 0 || !isFetchRestrictedPort(assignedPort)) {
        return candidate;
      }
      discarded.push(candidate);
    }
    throw new Error('无法分配不受 Fetch 限制的随机本地端口。');
  } finally {
    await Promise.all(
      discarded.map(s => new Promise<void>(resolve => s.close(() => resolve()))),
    );
  }
}

export async function startHttpServer(
  options: StartHttpServerOptions = {},
): Promise<RunningHttpServer> {
  await checkDataDirWritable();
  await cleanupStaleRuntime();

  const host = options.host ?? process.env.HOST ?? DEFAULT_SERVER_HOST;
  const requestedPort =
    options.port ?? (process.env.PORT ? Number.parseInt(process.env.PORT, 10) : DEFAULT_SERVER_PORT);
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw new Error(`无效的服务端口：${requestedPort}`);
  }

  const server = await bindHttpServer(host, requestedPort);

  const addr = server.address() as AddressInfo;
  const actualPort = addr.port;
  const localHostForUrl = host === '0.0.0.0' || host === '::' ? '127.0.0.1' : host;
  const resolvedBaseUrl = normalizeBaseUrl(
    options.baseUrl ?? process.env.BASE_URL ?? `http://${localHostForUrl}:${actualPort}`,
  );

  let oauthProvider: OwnerGitHubOAuthProvider;
  let app: ReturnType<typeof createMcpExpressApp>;
  try {
    oauthProvider =
      options.oauthProvider ??
      new OwnerGitHubOAuthProvider({
        ...options,
        baseUrl: resolvedBaseUrl,
      });
    app = createHttpApp({
      ...options,
      host,
      baseUrl: resolvedBaseUrl,
      oauthProvider,
    });
  } catch (error) {
    await new Promise<void>(resolve => server.close(() => resolve()));
    throw error;
  }

  server.on('request', app);

  const hcUrl = (options.hcBbSessionUrl ?? process.env.HC_BB_SESSION_URL ?? '').trim();
  const intervalMs = options.healthcheckIntervalMs ?? DEFAULT_HEALTHCHECK_INTERVAL_MS;
  let hcTimer: NodeJS.Timeout | undefined;
  if (hcUrl && intervalMs > 0) {
    hcTimer = setInterval(() => {
      void runSessionHealthcheckPing(hcUrl).catch(() => {});
    }, intervalMs);
    hcTimer.unref();
  }

  let closed = false;
  const installSignals = options.installSignalHandlers ?? true;
  const onSignal = () => {
    void closeServer();
  };

  async function closeServer(): Promise<void> {
    if (closed) {
      return;
    }
    closed = true;

    if (hcTimer) {
      clearInterval(hcTimer);
      hcTimer = undefined;
    }
    if (installSignals) {
      process.off('SIGTERM', onSignal);
      process.off('SIGINT', onSignal);
    }

    abortAllInProcessJobs('服务正在关闭，下载任务已中止。');
    await Promise.race([
      waitForInProcessJobs(),
      new Promise<void>(resolve => setTimeout(resolve, 5_000)),
    ]).catch(() => {});

    server.closeIdleConnections?.();
    await new Promise<void>(resolve => {
      server.close(() => resolve());
      setTimeout(() => {
        server.closeAllConnections?.();
        resolve();
      }, 5_000).unref();
    });
  }

  if (installSignals) {
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  }

  return {
    app,
    server,
    host,
    port: actualPort,
    baseUrl: resolvedBaseUrl,
    oauthProvider,
    close: closeServer,
  };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    return path.resolve(entry) === path.resolve(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  startHttpServer()
    .then(running => {
      console.log(
        JSON.stringify({
          event: 'server_started',
          host: running.host,
          port: running.port,
          baseUrl: running.baseUrl,
        }),
      );
    })
    .catch(error => {
      console.error(errorMessage(error));
      process.exitCode = 1;
    });
}
