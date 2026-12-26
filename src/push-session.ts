import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, readSessionStateWithMeta } from './store.js';
import { getStateFile, relevantState } from './session.js';
import { errorMessage } from './errors.js';
import type { SessionState } from './types.js';

export interface PushLocalSessionOptions {
  serverUrl?: string;
  token?: string;
  stateFile?: string;
  blackboardBaseUrl?: string;
  timeoutMs?: number;
}

export interface PushSessionResult {
  ok: boolean;
  targetOrigin: string;
  localCookieCount: number;
  remoteAuthenticated: boolean;
  remoteConnection: string;
  remoteHealthState: string;
  recovered: boolean;
  recoveryMethod: 'direct' | 'http';
  encrypted: boolean;
  savedAt: string | null;
  cookieCount: number;
  cookieDomains: Record<string, number>;
  originCount: number;
}

export function validatePushServerUrl(rawServerUrl: string): URL {
  const trimmed = rawServerUrl.trim();
  if (!trimmed) {
    throw new Error('未配置远程 MCP 服务地址（请提供 serverUrl 或设置 BB_REMOTE_URL）。');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('远程 MCP 服务地址格式无效。');
  }

  if (parsed.username || parsed.password || parsed.hash || parsed.search) {
    throw new Error('远程 MCP 服务地址不能包含内嵌凭据、查询参数或片段标识符。');
  }

  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol === 'https:') {
    return parsed;
  }

  if (parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    return parsed;
  }

  throw new Error(
    '拒绝通过非环回明文 HTTP 传输学校会话 Cookie；请使用 https:// 或 http://127.0.0.1 / http://localhost SSH 隧道地址。',
  );
}

export async function pushLocalSession(
  options: PushLocalSessionOptions = {},
): Promise<PushSessionResult> {
  const rawServerUrl = options.serverUrl ?? process.env.BB_REMOTE_URL ?? '';
  const targetBaseUrl = validatePushServerUrl(rawServerUrl);

  const token = (
    options.token ??
    process.env.BB_SESSION_PUSH_TOKEN ??
    process.env.SESSION_PUSH_TOKEN ??
    ''
  ).trim();
  if (!token || /[\r\n\x00-\x1f\s]/.test(token)) {
    throw new Error(
      '未配置有效的推送令牌（请提供 token 或设置 BB_SESSION_PUSH_TOKEN）。',
    );
  }

  const sourceFile = options.stateFile ?? getStateFile();
  const meta = await readSessionStateWithMeta<SessionState>(
    { cookies: [], origins: [] },
    sourceFile,
  );
  if (!meta.exists) {
    throw new Error('本机尚未保存学校登录会话，请先在本机完成 Blackboard 登录。');
  }

  const bbBaseUrl = options.blackboardBaseUrl ?? (await config()).baseUrl;
  const cleaned = relevantState(meta.state, bbBaseUrl);
  if (cleaned.cookies.length === 0) {
    throw new Error('本机会话中未找到有效的 Blackboard 或学校 SSO Cookie，请先重新登录。');
  }

  const baseHref = targetBaseUrl.href.endsWith('/')
    ? targetBaseUrl.href
    : `${targetBaseUrl.href}/`;
  const endpoint = new URL('admin/session', baseHref);

  const response = await fetch(endpoint.href, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'cuhksz-blackboard-session-push/0.2.0',
    },
    body: JSON.stringify(cleaned),
    // Never follow redirects when transmitting school session cookies or bearer tokens.
    redirect: 'manual',
    signal: AbortSignal.timeout(options.timeoutMs ?? 60_000),
  });

  if (response.status >= 300 && response.status < 400) {
    throw new Error(`远程服务返回了未预期的重定向（HTTP ${response.status}），已中止会话推送。`);
  }

  let body: Record<string, unknown> = {};
  try {
    body = (await response.json()) as Record<string, unknown>;
  } catch {
    body = {};
  }

  if (!response.ok || body.ok !== true) {
    const serverMessage =
      typeof body.message === 'string'
        ? body.message
        : typeof body.error_description === 'string'
          ? body.error_description
          : `HTTP ${response.status}`;
    throw new Error(`远程会话同步失败（HTTP ${response.status}）：${serverMessage}`);
  }

  const rawDomains =
    body.cookieDomains && typeof body.cookieDomains === 'object' && !Array.isArray(body.cookieDomains)
      ? (body.cookieDomains as Record<string, unknown>)
      : {};
  const cookieDomains: Record<string, number> = {};
  for (const [domain, count] of Object.entries(rawDomains)) {
    if (typeof count === 'number' && Number.isFinite(count)) {
      cookieDomains[domain] = count;
    }
  }

  return {
    ok: true,
    targetOrigin: targetBaseUrl.origin,
    localCookieCount: cleaned.cookies.length,
    remoteAuthenticated: Boolean(body.authenticated),
    remoteConnection: typeof body.connection === 'string' ? body.connection : 'connected',
    remoteHealthState: typeof body.healthState === 'string' ? body.healthState : 'healthy',
    recovered: Boolean(body.recovered),
    recoveryMethod: body.recoveryMethod === 'http' ? 'http' : 'direct',
    encrypted: Boolean(body.encrypted),
    savedAt: typeof body.savedAt === 'string' ? body.savedAt : null,
    cookieCount: typeof body.cookieCount === 'number' ? body.cookieCount : cleaned.cookies.length,
    cookieDomains,
    originCount: typeof body.originCount === 'number' ? body.originCount : 0,
  };
}

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    const resolvedEntry = path.resolve(entry);
    const resolvedSelf = path.resolve(fileURLToPath(import.meta.url));
    return (
      resolvedEntry === resolvedSelf &&
      /(?:^|[\\/])push-session\.[cm]?[jt]s$/i.test(resolvedSelf)
    );
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  const serverUrlArg = process.argv[2];
  pushLocalSession({ serverUrl: serverUrlArg })
    .then(result => {
      console.log(JSON.stringify(result, null, 2));
    })
    .catch(error => {
      console.error(errorMessage(error));
      process.exitCode = 1;
    });
}
