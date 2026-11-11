import { chromium, request, type APIRequestContext, type BrowserContext } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, dataDir, lock, readJson, writeJson } from './store.js';
import { stateFile, loginFile, verifySession, saveSession, recoverSession, relevantState, startSchoolSso, type SessionState } from './session.js';
export { isAuthenticatedPage, verifySession } from './session.js';
import { launchWorker } from './processes.js';
import { clearBrowserCaches } from './maintenance.js';

const finishFile = path.join(dataDir, 'finish-login');
type LoginState = { status: 'not_started' | 'opening' | 'waiting' | 'completed' | 'failed'; pid?: number; startedAt?: string; finishedAt?: string; message?: string; error?: string };
const pause = (ms: number) => new Promise(r => setTimeout(r, ms));
function alive(pid?: number) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error: any) { return error.code !== 'ESRCH'; }
}
export async function loginProgress() {
  let login = await readJson<LoginState>(loginFile, { status: 'not_started' });
  if (['opening', 'waiting'].includes(login.status) && login.pid && !alive(login.pid))
    login = { ...login, status: 'failed', error: '登录进程已结束，请重新连接。' };
  const saved = await fs.stat(stateFile).catch(() => undefined);
  return { login, savedAt: saved?.mtime.toISOString() ?? null, site: (await config()).baseUrl, dataDirectory: dataDir };
}
export async function authStatus(options: { recover?: boolean } = {}) {
  const local = await loginProgress();
  if (!local.savedAt) return { ...local, connection: 'not_connected', authenticated: false, message: '尚未保存登录会话，请连接账户。' };
  let http: APIRequestContext | undefined;
  try {
    const baseline = await readJson<SessionState>(stateFile, { cookies: [], origins: [] });
    http = await request.newContext({ storageState: baseline });
    let result = await verifySession(http, local.site);
    if (result.authenticated) await saveSession(baseline, await http.storageState(), local.site);
    const recoveryAttempted = result.connection === 'expired' && options.recover !== false;
    if (recoveryAttempted) result = await recoverSession();
    return { ...await loginProgress(), ...result, recoveryAttempted };
  } catch {
    return { ...local, connection: 'unavailable', authenticated: false, message: '无法读取已保存的会话，请重新连接账户。' };
  } finally { await http?.dispose(); }
}
export async function beginLogin() {
  // Serialize launches from panels, chats and CLI processes sharing the same state.
  const release = await lock('login-start');
  try {
    const { login } = await loginProgress();
    if (['opening', 'waiting'].includes(login.status) && alive(login.pid)) return login;
    const current = await authStatus();
    if (current.authenticated) return { status: 'completed', message: '已复用本机保存的登录会话。', savedAt: current.savedAt };
    await fs.unlink(finishFile).catch(() => {});
    const startedAt = new Date().toISOString();
    await writeJson(loginFile, { status: 'opening', startedAt });
    let pid: number;
    try { pid = await launchWorker('_login'); }
    catch {
      const failed = { status: 'failed', error: '无法启动登录程序。请重新加载已安装插件后重试。' };
      await writeJson(loginFile, failed); return failed;
    }
    for (let i = 0; i < 40; i++) {
      const state = await readJson<LoginState>(loginFile, { status: 'opening' });
      if (state.pid === pid && state.status !== 'opening') return state;
      if (!alive(pid)) {
        const failed = { status: 'failed', error: '登录程序启动失败。请重新加载插件，并检查本机是否安装 Microsoft Edge。' };
        await writeJson(loginFile, failed); return failed;
      }
      await pause(200);
    }
    return { status: 'opening', pid, startedAt, message: '正在打开学校登录窗口。登录成功后会自动保存。' };
  } finally { await release(); }
}
export async function finishLogin() {
  // Compatibility with older callers; successful login no longer needs this signal.
  const { login } = await loginProgress();
  if (!['opening', 'waiting'].includes(login.status)) return login;
  await fs.writeFile(finishFile, 'finish');
  return { ...login, message: '正在自动检查登录，成功后自动保存。' };
}
export async function loginWorker(options: { headless?: boolean; timeoutMs?: number; pollMs?: number } = {}) {
  const release = await lock('login');
  let context: BrowserContext | undefined;
  const startedAt = new Date().toISOString();
  const update = (state: Partial<LoginState>) => writeJson(loginFile, { pid: process.pid, startedAt, ...state });
  try {
    await update({ status: 'opening', message: '正在打开学校登录窗口。' });
    const cfg = await config();
    const baseline = await readJson<SessionState>(stateFile, { cookies: [], origins: [] });
    context = await chromium.launchPersistentContext(path.join(dataDir, 'browser-profile'), {
      headless: options.headless ?? false, channel: cfg.browserChannel === 'chromium' ? undefined : cfg.browserChannel,
      acceptDownloads: false, viewport: null,
    });
    await context.addCookies(relevantState(baseline, cfg.baseUrl).cookies);
    await update({ status: 'waiting', message: '请在专用浏览器中完成学校登录；成功后自动保存并关闭窗口。' });
    const page = context.pages()[0] || await context.newPage();
    await page.goto(cfg.baseUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(async () => {
      if (context?.pages().length) await update({ status: 'waiting', message: '学校页面暂时未加载成功，请在登录窗口重试或刷新。' });
    });
    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60 * 1000);
    let nextCheck = 0;
    let ssoStarted = false;
    while (Date.now() < deadline) {
      if (!context.pages().length) throw new Error('登录窗口已关闭，请重新连接。');
      let ready = false;
      for (const candidate of context.pages()) {
        if (new URL(candidate.url()).origin !== new URL(cfg.baseUrl).origin) continue;
        if (await candidate.locator('a[href*="action=logout"]').count().catch(() => 0)) { ready = true; break; }
        if (!ssoStarted) ssoStarted = await startSchoolSso(candidate, cfg.baseUrl).catch(() => false);
      }
      const requested = !!await fs.stat(finishFile).catch(() => undefined);
      if (requested) await fs.unlink(finishFile).catch(() => {});
      if ((ready || requested) && Date.now() >= nextCheck) {
        const result = await verifySession(context.request, cfg.baseUrl);
        if (result.authenticated) {
          await saveSession(baseline, await context.storageState({ indexedDB: true }), cfg.baseUrl, { browserState: true, renewed: true });
          await update({ status: 'completed', finishedAt: new Date().toISOString(), message: '已连接，登录会话已保存，可在其他聊天中复用。' });
          return;
        }
        await update({ status: 'waiting', message: result.message });
        nextCheck = Date.now() + 5000;
      }
      await pause(options.pollMs ?? 1000);
    }
    throw new Error('登录等待超过 15 分钟，请重新连接。');
  } catch (error) {
    const message = (error as Error).message;
    await update({ status: 'failed', error: /^(登录窗口已关闭|登录等待超过)/.test(message) ? message : '登录窗口无法完成操作，请确认 Microsoft Edge 可用后重试。' });
  } finally {
    await fs.unlink(finishFile).catch(() => {});
    if (context) {
      try { await context.close(); await clearBrowserCaches(); }
      catch { console.error('关闭登录窗口或清理浏览器缓存失败。'); }
    }
    await release();
  }
}
