import { load } from 'cheerio';
import { parse } from 'acorn';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  config,
  getDataDir,
  lock,
  readJson,
  readSessionState,
  readSessionStateWithMeta,
  writeJson,
  writeSessionState,
} from './store.js';
import { withSerial } from './concurrency.js';
import { CookieJarHttpClient } from './http.js';
import type { SessionState } from './types.js';

export type { SessionState } from './types.js';

export function getStateFile(): string {
  const current = path.join(getDataDir(), 'storage-state.json');
  if (stateFile !== current) {
    stateFile = current;
  }
  return current;
}

export function getLoginFile(): string {
  const current = path.join(getDataDir(), 'login.json');
  if (loginFile !== current) {
    loginFile = current;
  }
  return current;
}

export let stateFile: string = path.join(getDataDir(), 'storage-state.json');
export let loginFile: string = path.join(getDataDir(), 'login.json');

export const portal = '/webapps/portal/execute/tabs/tabAction?tab_tab_group_id=_2_1';

export interface Verification {
  connection: 'connected' | 'expired' | 'unavailable';
  authenticated: boolean;
  message: string;
}

export interface SessionHttpResponseLike {
  status(): number;
  ok(): boolean;
  url(): string;
  text(): Promise<string>;
  dispose(): Promise<void>;
}

export interface SessionHttpLike {
  get(
    url: string,
    options?: { timeout?: number; maxRedirects?: number },
  ): Promise<SessionHttpResponseLike>;
}

export interface BrowserPageLike {
  url(): string;
  content(): Promise<string>;
  goto(
    url: string,
    options?: { waitUntil?: 'domcontentloaded' | 'load' | 'networkidle'; timeout?: number },
  ): Promise<unknown>;
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const empty = (): SessionState => ({ cookies: [], origins: [] });
const equal = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const cookieKey = (c: SessionState['cookies'][number]): string =>
  JSON.stringify([c.domain.toLowerCase(), c.path || '/', c.name, c.partitionKey]);

export function looksLikeLogin(html: string, url: string, base: string): boolean {
  return (
    new URL(url).origin !== new URL(base).origin ||
    /\/webapps\/login|\/cas\/login|\/adfs\//i.test(url) ||
    /<input[^>]+type\s*=\s*["']password["']/i.test(html) ||
    /<form\b[^>]*action\s*=\s*["'][^"']*\/authValidate\/customLogin(?:\?|["'])/i.test(html)
  );
}

export function isAuthenticatedPage(html: string, url: string, baseUrl: string): boolean {
  if (looksLikeLogin(html, url, baseUrl)) {
    return false;
  }
  const baseOrigin = new URL(baseUrl).origin;
  return load(html)('a[href]')
    .toArray()
    .some(anchor => {
      try {
        const u = new URL(anchor.attribs.href, baseUrl);
        return u.origin === baseOrigin && u.searchParams.get('action') === 'logout';
      } catch {
        return false;
      }
    });
}

export async function verifySession(
  http: SessionHttpLike,
  baseUrl: string,
): Promise<Verification> {
  try {
    const response = await http.get(new URL(portal, baseUrl).href, { timeout: 20_000 });
    try {
      const html = await response.text();
      if ([401, 403].includes(response.status()) || looksLikeLogin(html, response.url(), baseUrl)) {
        return {
          connection: 'expired',
          authenticated: false,
          message: 'BB 会话已失效，需要恢复学校登录。',
        };
      }
      if (!response.ok()) {
        return {
          connection: 'unavailable',
          authenticated: false,
          message: `Blackboard 暂时无法访问（HTTP ${response.status()}），已保存的会话仍保留。`,
        };
      }
      if (isAuthenticatedPage(html, response.url(), baseUrl)) {
        return {
          connection: 'connected',
          authenticated: true,
          message: '已连接，当前会话可用。',
        };
      }
      return {
        connection: 'unavailable',
        authenticated: false,
        message: '尚未识别到登录标识，请在学校页面确认已进入 Blackboard。',
      };
    } finally {
      await response.dispose();
    }
  } catch {
    return {
      connection: 'unavailable',
      authenticated: false,
      message: '暂时无法连接 Blackboard，无法验证登录状态；已保存的会话仍保留。',
    };
  }
}

export function relevantState(state: SessionState, baseUrl: string): SessionState {
  const host = new URL(baseUrl).hostname.toLowerCase();
  const allowed = (domain: string): boolean => {
    const normalized = domain.toLowerCase();
    const bare = normalized.replace(/^\./, '');
    const hosts = host === 'bb.cuhk.edu.cn' ? [host, 'sts.cuhk.edu.cn'] : [host];
    return (
      hosts.some(h => h === bare || (normalized.startsWith('.') && h.endsWith('.' + bare))) ||
      (host === 'bb.cuhk.edu.cn' &&
        (bare === 'duosecurity.com' || bare.endsWith('.duosecurity.com')))
    );
  };
  return {
    cookies: state.cookies.filter(c => allowed(c.domain)),
    origins: state.origins.filter(o => allowed(new URL(o.origin).hostname)),
  };
}

// Merge only this context's changes, and only where no newer process changed the same value.
export function mergeSessionStates(
  baseline: SessionState,
  next: SessionState,
  current: SessionState,
): SessionState {
  const before = new Map(baseline.cookies.map(c => [cookieKey(c), c]));
  const after = new Map(next.cookies.map(c => [cookieKey(c), c]));
  const merged = new Map(current.cookies.map(c => [cookieKey(c), c]));

  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (equal(before.get(key), after.get(key)) || !equal(merged.get(key), before.get(key))) {
      continue;
    }
    const changed = after.get(key);
    if (changed) {
      merged.set(key, changed);
    } else {
      merged.delete(key);
    }
  }

  const origins = new Map(current.origins.map(o => [o.origin, o]));
  for (const origin of next.origins) {
    const old = baseline.origins.find(o => o.origin === origin.origin);
    if (!equal(old, origin) && equal(origins.get(origin.origin), old)) {
      origins.set(origin.origin, origin);
    }
  }

  // HTTP request clients contain no browser localStorage; its absence must not erase browser storage.
  return {
    cookies: [...merged.values()],
    origins: [...origins.values()],
  };
}

export async function sessionLock(
  name: string,
  timeoutMs = 30_000,
): Promise<() => Promise<void>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await lock(name);
    } catch (error) {
      const lockPath = path.join(getDataDir(), `${name}.lock`);
      const exists = Boolean(await fs.stat(lockPath).catch(() => undefined));
      if (Date.now() >= deadline || !exists) {
        throw error;
      }
      await pause(100);
    }
  }
}

export async function saveSession(
  baseline: SessionState,
  next: SessionState,
  baseUrl: string,
  options: { browserState?: boolean; renewed?: boolean } = {},
): Promise<SessionState> {
  return withSerial('session-save', async () => {
    const release = await sessionLock('session-state', 5_000);
    try {
      const targetFile = getStateFile();
      const meta = await readSessionStateWithMeta<SessionState>(empty(), targetFile);
      const current = meta.state;

      // HTTP requests cannot update browser storage, and storageState() can omit IndexedDB.
      const changes = options.browserState ? next : { ...next, origins: [] };
      const host = new URL(baseUrl).hostname.toLowerCase();
      const identity = (s: SessionState) =>
        s.cookies
          .filter(
            c =>
              c.domain.replace(/^\./, '').toLowerCase() === host &&
              (c.path || '/') === '/' &&
              ['JSESSIONID', 's_session_id'].includes(c.name),
          )
          .map(c => [cookieKey(c), c.value])
          .sort();

      // A newer root session also invalidates path cookies created by old in-flight requests.
      if (!options.renewed && !equal(identity(baseline), identity(current))) {
        const upgradeExisting =
          Boolean(process.env.STORAGE_ENCRYPTION_SECRET) && meta.exists && !meta.encrypted;
        if (upgradeExisting) {
          await writeSessionState(current, targetFile);
        }
        return current;
      }

      const merged = relevantState(mergeSessionStates(baseline, changes, current), baseUrl);
      // Login/renewal holds the shared login lock and has just verified this complete cookie jar.
      if (options.renewed) {
        merged.cookies = relevantState(next, baseUrl).cookies;
      }

      const needsEncryptionUpgrade =
        Boolean(process.env.STORAGE_ENCRYPTION_SECRET) && meta.exists && !meta.encrypted;
      if (!equal(merged, current) || needsEncryptionUpgrade) {
        await writeSessionState(merged, targetFile);
      }
      return merged;
    } finally {
      await release();
    }
  });
}

const callbackPath = '/webapps/bb-SSOIntegrationOAuth2-BBLEARN/authValidate/getCode';
const authorizePath = '/adfs/oauth2/authorize';

function identityOrigin(baseUrl: string): string {
  const base = new URL(baseUrl);
  return base.hostname === 'bb.cuhk.edu.cn' ? 'https://sts.cuhk.edu.cn' : base.origin;
}

// Extract the native login button's literal target, never evaluate its JavaScript.
export function schoolLoginUrl(html: string, baseUrl: string): string | null {
  try {
    const $ = load(html);
    const buttons = $('form#login input[name="login"][type="button"]');
    if (buttons.length !== 1) {
      return null;
    }
    const code = buttons.attr('onclick');
    if (!code || code.length > 4096) {
      return null;
    }
    const ast = parse(code, { ecmaVersion: 2022 });
    if (ast.body.length !== 1 || ast.body[0].type !== 'ExpressionStatement') {
      return null;
    }
    const expr: any = ast.body[0].expression;
    if (
      expr.type !== 'AssignmentExpression' ||
      expr.operator !== '=' ||
      expr.left.type !== 'MemberExpression' ||
      expr.left.computed ||
      expr.left.object.type !== 'Identifier' ||
      expr.left.object.name !== 'location' ||
      expr.left.property.name !== 'href' ||
      expr.right.type !== 'Literal' ||
      typeof expr.right.value !== 'string'
    ) {
      return null;
    }
    const u = new URL(expr.right.value);
    const params = u.searchParams;
    if (
      u.origin !== identityOrigin(baseUrl) ||
      u.pathname !== authorizePath ||
      u.username ||
      u.password ||
      u.hash
    ) {
      return null;
    }
    if (
      [...params.keys()].some(
        k =>
          !['response_type', 'client_id', 'redirect_uri'].includes(k) ||
          params.getAll(k).length !== 1,
      )
    ) {
      return null;
    }
    if (
      params.get('response_type') !== 'code' ||
      !/^[0-9a-f-]{36}$/i.test(params.get('client_id') || '') ||
      params.get('redirect_uri') !== new URL(callbackPath, baseUrl).href
    ) {
      return null;
    }
    return u.href;
  } catch {
    return null;
  }
}

export async function startSchoolSso(page: BrowserPageLike, baseUrl: string): Promise<boolean> {
  if (new URL(page.url()).origin !== new URL(baseUrl).origin) {
    return false;
  }
  const url = schoolLoginUrl(await page.content(), baseUrl);
  if (!url) {
    return false;
  }
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  return true;
}

function allowedLoginHop(url: URL, baseUrl: string): boolean {
  if (url.username || url.password || url.hash || url.searchParams.has('action')) {
    return false;
  }
  if (url.origin === identityOrigin(baseUrl) && url.pathname === authorizePath) {
    return true;
  }
  return (
    url.origin === new URL(baseUrl).origin &&
    [
      '/',
      callbackPath,
      '/webapps/portal/execute/defaultTab',
      '/webapps/portal/execute/tabs/tabAction',
    ].includes(url.pathname)
  );
}

export async function restoreWithHttp(
  baseUrl: string,
  state: SessionState,
  timeoutMs = 45_000,
): Promise<Verification & { state: SessionState | null }> {
  const http = new CookieJarHttpClient({
    storageState: relevantState(state, baseUrl),
  });
  const interactive = {
    connection: 'expired' as const,
    authenticated: false,
    state: null,
    message: '学校单点登录需要人工操作，请调用 begin_login 完成密码或验证步骤。',
  };

  try {
    const deadline = Date.now() + timeoutMs;
    let url = new URL(baseUrl).href;
    let started = false;

    for (let hop = 0; hop < 12; hop++) {
      if (!allowedLoginHop(new URL(url), baseUrl)) {
        return interactive;
      }
      if (Date.now() >= deadline) {
        throw new Error('SSO recovery timed out');
      }
      const response = await http.get(url, {
        maxRedirects: 0,
        timeout: Math.min(20_000, deadline - Date.now()),
      });
      try {
        if ([301, 302, 303, 307, 308].includes(response.status())) {
          const next = response.headers().location;
          if (!next) {
            throw new Error('Missing SSO redirect');
          }
          url = new URL(next, url).href;
          continue;
        }
        if ([401, 403].includes(response.status())) {
          return interactive;
        }
        if (!response.ok()) {
          throw new Error('SSO endpoint unavailable');
        }
        const html = await response.text();
        if (isAuthenticatedPage(html, response.url(), baseUrl)) {
          const verified = await verifySession(http, baseUrl);
          return {
            ...verified,
            state: verified.authenticated ? await http.storageState() : null,
          };
        }
        const target =
          !started && new URL(url).origin === new URL(baseUrl).origin
            ? schoolLoginUrl(html, baseUrl)
            : null;
        if (!target) {
          return interactive;
        }
        started = true;
        url = target;
      } finally {
        await response.dispose();
      }
    }
    return interactive;
  } catch {
    return {
      connection: 'unavailable' as const,
      authenticated: false,
      state: null,
      message: '暂时无法通过学校 SSO 恢复连接；已有登录数据保留，请检查网络后重试。',
    };
  } finally {
    await http.dispose();
  }
}

export async function recoverSession(
  failedState?: SessionState,
): Promise<Verification & { recovered?: boolean }> {
  return withSerial('session-recovery', async () => {
    const release = await sessionLock('login', 30_000).catch(() => null);
    if (!release) {
      return {
        connection: 'expired',
        authenticated: false,
        message: '另一个登录操作正在进行，请查看 login_progress。',
      };
    }

    try {
      const cfg = await config();
      const currentStateFile = getStateFile();
      const currentLoginFile = getLoginFile();
      const baseline = await readSessionState<SessionState | null>(null, currentStateFile);
      if (!baseline) {
        return {
          connection: 'expired',
          authenticated: false,
          message: '尚未保存学校登录，请调用 begin_login。',
        };
      }

      // Another process may already have renewed the session while we waited for the lock.
      const http = new CookieJarHttpClient({ storageState: baseline });
      try {
        const check = await verifySession(http, cfg.baseUrl);
        const changed =
          failedState &&
          !equal(relevantState(failedState, cfg.baseUrl), relevantState(baseline, cfg.baseUrl));
        if (check.authenticated && (!failedState || changed)) {
          await saveSession(baseline, await http.storageState(), cfg.baseUrl);
          return check;
        }
        if (check.connection === 'unavailable') {
          return check;
        }
      } finally {
        await http.dispose();
      }

      const login = await readJson<Record<string, any>>(currentLoginFile, {});
      if (
        login.recovery?.outcome === 'interaction_required' &&
        Date.now() - Date.parse(login.recovery.attemptedAt) < 60_000
      ) {
        return {
          connection: 'expired',
          authenticated: false,
          message: '学校登录需要人工操作，请调用 begin_login；一分钟内不重复后台尝试。',
        };
      }

      const attemptedAt = new Date().toISOString();
      // A confirmed failed application session can coexist with a valid portal/SSO session.
      // Start a new BB session in memory while keeping SSO; never log out the real session.
      const host = new URL(cfg.baseUrl).hostname.toLowerCase();
      const seed: SessionState = {
        ...baseline,
        cookies: baseline.cookies.filter(
          c =>
            !(
              c.domain.replace(/^\./, '').toLowerCase() === host &&
              (c.name === 'JSESSIONID' || c.name === 's_session_id')
            ),
        ),
      };

      let result: Awaited<ReturnType<typeof restoreWithHttp>>;
      try {
        result = await restoreWithHttp(cfg.baseUrl, seed);
      } catch {
        return {
          connection: 'unavailable',
          authenticated: false,
          message: '后台登录恢复未能完成；已有登录数据保留，请检查网络或调用 begin_login。',
        };
      }

      if (result.state) {
        await saveSession(baseline, result.state, cfg.baseUrl, { renewed: true });
        await writeJson(currentLoginFile, {
          status: 'completed',
          finishedAt: new Date().toISOString(),
          message: '已通过学校 SSO 的 HTTP 流程恢复 BB 会话。',
          recovery: { attemptedAt, outcome: 'restored', method: 'http' },
        });
        return {
          connection: 'connected',
          authenticated: true,
          recovered: true,
          message: '已通过学校 SSO 的 HTTP 流程恢复 BB 会话，无需浏览器。',
        };
      }

      if (result.connection === 'expired') {
        await writeJson(currentLoginFile, {
          ...login,
          recovery: { attemptedAt, outcome: 'interaction_required' },
        });
      }
      return {
        connection: result.connection,
        authenticated: false,
        message: result.message,
      };
    } finally {
      await release();
    }
  });
}
