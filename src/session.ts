import { request, type APIRequestContext, type Page } from 'playwright';
import { load } from 'cheerio';
import { parse } from 'acorn';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, dataDir, lock, readJson, writeJson } from './store.js';
import { withSerial } from './concurrency.js';

export const stateFile = path.join(dataDir, 'storage-state.json');
export const loginFile = path.join(dataDir, 'login.json');
export const portal = '/webapps/portal/execute/tabs/tabAction?tab_tab_group_id=_2_1';
export type SessionState = Awaited<ReturnType<APIRequestContext['storageState']>>;
export type Verification = { connection: 'connected' | 'expired' | 'unavailable'; authenticated: boolean; message: string };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
const empty = (): SessionState => ({ cookies: [], origins: [] });
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const cookieKey = (c: SessionState['cookies'][number]) => JSON.stringify([c.domain, c.path, c.name, (c as any).partitionKey]);

export function looksLikeLogin(html: string, url: string, base: string): boolean {
  return new URL(url).origin !== new URL(base).origin || /\/webapps\/login|\/cas\/login|\/adfs\//i.test(url) ||
    /<input[^>]+type\s*=\s*["']password["']/i.test(html) ||
    /<form\b[^>]*action\s*=\s*["'][^"']*\/authValidate\/customLogin(?:\?|["'])/i.test(html);
}
export function isAuthenticatedPage(html: string, url: string, baseUrl: string) {
  if (looksLikeLogin(html, url, baseUrl)) return false;
  return load(html)('a[href]').toArray().some(a => {
    try { const u = new URL(a.attribs.href, baseUrl); return u.origin === new URL(baseUrl).origin && u.searchParams.get('action') === 'logout'; }
    catch { return false; }
  });
}
export async function verifySession(http: APIRequestContext, baseUrl: string): Promise<Verification> {
  try {
    const response = await http.get(new URL(portal, baseUrl).href, { timeout: 10000 });
    try {
      const html = await response.text();
      if ([401, 403].includes(response.status()) || looksLikeLogin(html, response.url(), baseUrl))
        return { connection: 'expired', authenticated: false, message: 'BB 会话已失效，需要恢复学校登录。' };
      if (!response.ok()) return { connection: 'unavailable', authenticated: false, message: `Blackboard 暂时无法访问（HTTP ${response.status()}），已保存的会话仍保留。` };
      if (isAuthenticatedPage(html, response.url(), baseUrl)) return { connection: 'connected', authenticated: true, message: '已连接，当前会话可用。' };
      return { connection: 'unavailable', authenticated: false, message: '尚未识别到登录标识，请在学校页面确认已进入 Blackboard。' };
    } finally { await response.dispose(); }
  } catch { return { connection: 'unavailable', authenticated: false, message: '暂时无法连接 Blackboard，无法验证登录状态；已保存的会话仍保留。' }; }
}

export function relevantState(state: SessionState, baseUrl: string): SessionState {
  const host = new URL(baseUrl).hostname;
  const allowed = (domain: string) => {
    const d = domain.replace(/^\./, '');
    const hosts = host === 'bb.cuhk.edu.cn' ? [host, 'sts.cuhk.edu.cn'] : [host];
    return hosts.some(h => h === d || domain.startsWith('.') && h.endsWith('.' + d)) ||
      host === 'bb.cuhk.edu.cn' && (d === 'duosecurity.com' || d.endsWith('.duosecurity.com'));
  };
  return { cookies: state.cookies.filter(c => allowed(c.domain)), origins: state.origins.filter(o => allowed(new URL(o.origin).hostname)) };
}

// Merge only this context's changes, and only where no newer process changed the same value.
export function mergeSessionStates(baseline: SessionState, next: SessionState, current: SessionState): SessionState {
  const before = new Map(baseline.cookies.map(c => [cookieKey(c), c]));
  const after = new Map(next.cookies.map(c => [cookieKey(c), c]));
  const merged = new Map(current.cookies.map(c => [cookieKey(c), c]));
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    if (equal(before.get(key), after.get(key)) || !equal(merged.get(key), before.get(key))) continue;
    const changed = after.get(key);
    if (changed) merged.set(key, changed); else merged.delete(key);
  }
  const origins = new Map(current.origins.map(o => [o.origin, o]));
  for (const origin of next.origins) {
    const old = baseline.origins.find(o => o.origin === origin.origin);
    if (!equal(old, origin) && equal(origins.get(origin.origin), old)) origins.set(origin.origin, origin);
  }
  // Request contexts contain no localStorage; its absence must not erase browser storage.
  return { cookies: [...merged.values()], origins: [...origins.values()] };
}
export async function sessionLock(name: string, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try { return await lock(name); }
    catch (e) {
      if (Date.now() >= deadline || !await fs.stat(path.join(dataDir, name + '.lock')).catch(() => undefined)) throw e;
      await pause(100);
    }
  }
}
export async function saveSession(baseline: SessionState, next: SessionState, baseUrl: string, options: { browserState?: boolean; renewed?: boolean } = {}) {
  return withSerial('session-save', async () => {
    const release = await sessionLock('session-state', 5000);
    try {
      const current = await readJson<SessionState>(stateFile, empty());
      // HTTP requests cannot update browser storage, and storageState() can omit IndexedDB.
      const changes = options.browserState ? next : { ...next, origins: [] };
      const identity = (s: SessionState) => s.cookies.filter(c => c.domain.replace(/^\./, '') === new URL(baseUrl).hostname &&
        c.path === '/' && ['JSESSIONID', 's_session_id'].includes(c.name)).map(c => [cookieKey(c), c.value]).sort();
      // A newer root session also invalidates path cookies created by old in-flight requests.
      if (!options.renewed && !equal(identity(baseline), identity(current))) return current;
      const merged = relevantState(mergeSessionStates(baseline, changes, current), baseUrl);
      // Login/renewal holds the shared login lock and has just verified this complete cookie jar.
      if (options.renewed) merged.cookies = relevantState(next, baseUrl).cookies;
      if (!equal(merged, current)) await writeJson(stateFile, merged);
      return merged;
    } finally { await release(); }
  });
}

const callbackPath = '/webapps/bb-SSOIntegrationOAuth2-BBLEARN/authValidate/getCode';
const authorizePath = '/adfs/oauth2/authorize';
function identityOrigin(baseUrl: string) {
  const base = new URL(baseUrl);
  return base.hostname === 'bb.cuhk.edu.cn' ? 'https://sts.cuhk.edu.cn' : base.origin;
}
// Extract the native login button's literal target, never evaluate its JavaScript.
export function schoolLoginUrl(html: string, baseUrl: string): string | null {
  try {
    const $ = load(html), buttons = $('form#login input[name="login"][type="button"]');
    if (buttons.length !== 1) return null;
    const code = buttons.attr('onclick'); if (!code || code.length > 4096) return null;
    const ast = parse(code, { ecmaVersion: 2022 });
    if (ast.body.length !== 1 || ast.body[0].type !== 'ExpressionStatement') return null;
    const e: any = ast.body[0].expression;
    if (e.type !== 'AssignmentExpression' || e.operator !== '=' || e.left.type !== 'MemberExpression' || e.left.computed ||
      e.left.object.type !== 'Identifier' || e.left.object.name !== 'location' || e.left.property.name !== 'href' ||
      e.right.type !== 'Literal' || typeof e.right.value !== 'string') return null;
    const u = new URL(e.right.value), p = u.searchParams;
    if (u.origin !== identityOrigin(baseUrl) || u.pathname !== authorizePath || u.username || u.password || u.hash) return null;
    if ([...p.keys()].some(k => !['response_type', 'client_id', 'redirect_uri'].includes(k) || p.getAll(k).length !== 1)) return null;
    if (p.get('response_type') !== 'code' || !/^[0-9a-f-]{36}$/i.test(p.get('client_id') || '') ||
      p.get('redirect_uri') !== new URL(callbackPath, baseUrl).href) return null;
    return u.href;
  } catch { return null; }
}
export async function startSchoolSso(page: Page, baseUrl: string): Promise<boolean> {
  if (new URL(page.url()).origin !== new URL(baseUrl).origin) return false;
  const url = schoolLoginUrl(await page.content(), baseUrl);
  if (!url) return false;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 }); return true;
}
function allowedLoginHop(url: URL, baseUrl: string) {
  if (url.username || url.password || url.hash || url.searchParams.has('action')) return false;
  if (url.origin === identityOrigin(baseUrl) && url.pathname === authorizePath) return true;
  return url.origin === new URL(baseUrl).origin && ['/', callbackPath, '/webapps/portal/execute/defaultTab',
    '/webapps/portal/execute/tabs/tabAction'].includes(url.pathname);
}
export async function restoreWithHttp(baseUrl: string, state: SessionState, timeoutMs = 25000) {
  const http = await request.newContext({ storageState: relevantState(state, baseUrl) });
  const interactive = { connection: 'expired' as const, authenticated: false, state: null,
    message: '学校单点登录需要人工操作，请调用 begin_login 完成密码或验证步骤。' };
  try {
    const deadline = Date.now() + timeoutMs;
    let url = new URL(baseUrl).href, started = false;
    for (let hop = 0; hop < 12; hop++) {
      if (!allowedLoginHop(new URL(url), baseUrl)) return interactive;
      if (Date.now() >= deadline) throw new Error('SSO recovery timed out');
      const response = await http.get(url, { maxRedirects: 0, timeout: Math.min(10000, deadline - Date.now()) });
      try {
        if ([301,302,303,307,308].includes(response.status())) {
          const next = response.headers().location;
          if (!next) throw new Error('Missing SSO redirect');
          url = new URL(next, url).href; continue;
        }
        if ([401,403].includes(response.status())) return interactive;
        if (!response.ok()) throw new Error('SSO endpoint unavailable');
        const html = await response.text();
        if (isAuthenticatedPage(html, response.url(), baseUrl)) {
          const verified = await verifySession(http, baseUrl);
          return { ...verified, state: verified.authenticated ? await http.storageState() : null };
        }
        const target = !started && new URL(url).origin === new URL(baseUrl).origin ? schoolLoginUrl(html, baseUrl) : null;
        if (!target) return interactive;
        started = true; url = target;
      } finally { await response.dispose(); }
    }
    return interactive;
  } catch { return { connection: 'unavailable' as const, authenticated: false, state: null,
    message: '暂时无法通过学校 SSO 恢复连接；已有登录数据保留，请检查网络后重试。' }; }
  finally { await http.dispose(); }
}

export async function recoverSession(failedState?: SessionState): Promise<Verification & { recovered?: boolean }> {
  return withSerial('session-recovery', async () => {
    const release = await sessionLock('login', 30000).catch(() => null);
    if (!release) return { connection: 'expired', authenticated: false, message: '另一个登录操作正在进行，请查看 login_progress。' };
    try {
      const cfg = await config(), baseline = await readJson<SessionState | null>(stateFile, null);
      if (!baseline) return { connection: 'expired', authenticated: false, message: '尚未保存学校登录，请调用 begin_login。' };
      // Another process may already have renewed the session while we waited.
      const http = await request.newContext({ storageState: baseline });
      try {
        const check = await verifySession(http, cfg.baseUrl);
        const changed = failedState && !equal(relevantState(failedState, cfg.baseUrl), relevantState(baseline, cfg.baseUrl));
        if (check.authenticated && (!failedState || changed)) { await saveSession(baseline, await http.storageState(), cfg.baseUrl); return check; }
        if (check.connection === 'unavailable') return check;
      } finally { await http.dispose(); }
      const login = await readJson<Record<string, any>>(loginFile, {});
      if (login.recovery?.outcome === 'interaction_required' && Date.now() - Date.parse(login.recovery.attemptedAt) < 60000)
        return { connection: 'expired', authenticated: false, message: '学校登录需要人工操作，请调用 begin_login；一分钟内不重复后台尝试。' };
      const attemptedAt = new Date().toISOString();
      let result: Awaited<ReturnType<typeof restoreWithHttp>>;
      // A confirmed failed application session can coexist with a valid portal session.
      // Start a new BB session in memory while keeping SSO; never log out the real session.
      const host = new URL(cfg.baseUrl).hostname;
      const seed = { ...baseline, cookies: baseline.cookies.filter(c => !(c.domain.replace(/^\./, '') === host &&
        (c.name === 'JSESSIONID' || c.name === 's_session_id'))) };
      try { result = await restoreWithHttp(cfg.baseUrl, seed); }
      catch { return { connection: 'unavailable', authenticated: false, message: '后台登录恢复未能完成；已有登录数据保留，请检查网络或调用 begin_login。' }; }
      if (result.state) {
        await saveSession(baseline, result.state, cfg.baseUrl, { renewed: true });
        await writeJson(loginFile, { status: 'completed', finishedAt: new Date().toISOString(),
          message: '已通过学校 SSO 的 HTTP 流程恢复 BB 会话。', recovery: { attemptedAt, outcome: 'restored', method: 'http' } });
        return { connection: 'connected', authenticated: true, recovered: true, message: '已通过学校 SSO 的 HTTP 流程恢复 BB 会话，无需浏览器。' };
      }
      if (result.connection === 'expired') await writeJson(loginFile, { ...login, recovery: { attemptedAt, outcome: 'interaction_required' } });
      return { connection: result.connection, authenticated: false, message: result.message };
    } finally { await release(); }
  });
}
