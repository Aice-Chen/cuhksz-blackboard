import fs from 'node:fs/promises';
import path from 'node:path';
import {
  bootId,
  config,
  getDataDir,
  isOwnerAlive,
  isPidAlive,
  lock,
  readJson,
  readSessionState,
  writeJson,
} from './store.js';
import {
  getLoginFile,
  getStateFile,
  recoverSession,
  relevantState,
  saveSession,
  startSchoolSso,
  verifySession,
  type SessionState,
  type Verification,
} from './session.js';
import { CookieJarHttpClient } from './http.js';
import { launchWorker } from './processes.js';
import { clearBrowserCaches } from './maintenance.js';
import { errorMessage } from './errors.js';
import type { AuthHealthState, Config } from './types.js';

export { isAuthenticatedPage, verifySession } from './session.js';

export interface LoginState {
  status: 'not_started' | 'opening' | 'waiting' | 'completed' | 'failed';
  pid?: number;
  bootId?: string;
  startedAt?: string;
  finishedAt?: string;
  message?: string;
  error?: string;
  runtimeMode?: 'local' | 'server';
}

const pause = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

function getFinishFile(): string {
  return path.join(getDataDir(), 'finish-login');
}

function isServerRuntime(): boolean {
  return process.env.BB_RUNTIME_MODE === 'server';
}

function toHealthState(
  connection: Verification['connection'] | 'not_connected',
  authenticated: boolean,
): AuthHealthState {
  if (authenticated && connection === 'connected') {
    return 'healthy';
  }
  if (connection === 'unavailable') {
    return 'degraded_upstream';
  }
  return 'reauth_required';
}

function browserLabel(channel: Config['browserChannel']): string {
  if (channel === 'chrome') {
    return 'Google Chrome';
  }
  if (channel === 'chromium') {
    return 'Chromium';
  }
  return 'Microsoft Edge';
}

function formatLoginWorkerError(error: unknown, channel: Config['browserChannel']): string {
  const raw = error instanceof Error ? error.message : String(error ?? '');
  if (/^(登录窗口已关闭|登录等待超过|服务器模式|会话文件已加密|无法解密)/.test(raw)) {
    return errorMessage(error);
  }
  if (/Cannot find package 'playwright'|ERR_MODULE_NOT_FOUND/i.test(raw)) {
    return '当前环境未安装 Playwright 浏览器组件，无法打开本地登录窗口。';
  }
  if (/Missing X server|DISPLAY/i.test(raw)) {
    return '当前环境缺少图形界面（DISPLAY），无法打开交互式登录窗口。';
  }
  if (/Executable doesn't exist|browserType\.launch|channel/i.test(raw)) {
    return `无法启动 ${browserLabel(channel)} 浏览器，请确认本机已安装该浏览器后重试。`;
  }
  if (/ProcessSingleton|profile appears to be in use/i.test(raw)) {
    return '专用登录浏览器配置目录正被占用，请关闭残留登录窗口后重试。';
  }
  return `登录未能完成：${errorMessage(error)}`;
}

export async function loginProgress() {
  const dir = getDataDir();
  let login = await readJson<LoginState>(getLoginFile(), { status: 'not_started' });
  if (
    ['opening', 'waiting'].includes(login.status) &&
    login.pid &&
    !isOwnerAlive(login.pid, login.bootId)
  ) {
    login = {
      ...login,
      status: 'failed',
      error: '登录进程已结束，请重新连接。',
    };
  }
  const saved = await fs.stat(getStateFile()).catch(() => undefined);
  return {
    login,
    savedAt: saved?.mtime.toISOString() ?? null,
    site: (await config()).baseUrl,
    dataDirectory: dir,
  };
}

export async function authStatus(options: { recover?: boolean } = {}) {
  const local = await loginProgress();
  if (!local.savedAt) {
    return {
      ...local,
      connection: 'not_connected' as const,
      authenticated: false,
      healthState: 'reauth_required' as AuthHealthState,
      message: '尚未保存登录会话，请连接账户。',
    };
  }

  let http: CookieJarHttpClient | undefined;
  try {
    const baseline = await readSessionState<SessionState>(
      { cookies: [], origins: [] },
      getStateFile(),
    );
    http = new CookieJarHttpClient({ storageState: baseline });
    let result = await verifySession(http, local.site);
    if (result.authenticated) {
      await saveSession(baseline, await http.storageState(), local.site);
    }
    const recoveryAttempted = result.connection === 'expired' && options.recover !== false;
    if (recoveryAttempted) {
      result = await recoverSession();
    }
    const healthState = toHealthState(result.connection, result.authenticated);
    return {
      ...(await loginProgress()),
      ...result,
      healthState,
      recoveryAttempted,
    };
  } catch {
    return {
      ...local,
      connection: 'unavailable' as const,
      authenticated: false,
      healthState: 'reauth_required' as AuthHealthState,
      message: '无法读取已保存的会话，请重新连接账户。',
    };
  } finally {
    await http?.dispose();
  }
}

export async function beginLogin() {
  // Serialize launches from panels, chats and CLI processes sharing the same state.
  const release = await lock('login-start');
  try {
    const { login } = await loginProgress();
    if (['opening', 'waiting'].includes(login.status) && isOwnerAlive(login.pid, login.bootId)) {
      return login;
    }

    const current = await authStatus();
    if (current.authenticated) {
      return {
        status: 'completed' as const,
        healthState: 'healthy' as AuthHealthState,
        message: isServerRuntime()
          ? '已复用服务器保存的登录会话。'
          : '已复用本机保存的登录会话。',
        savedAt: current.savedAt,
      };
    }

    if (isServerRuntime()) {
      return {
        status: 'failed' as const,
        runtimeMode: 'server' as const,
        healthState: current.healthState,
        savedAt: current.savedAt,
        message:
          '当前运行在服务器无头模式（BB_RUNTIME_MODE=server），不支持在服务端启动本地浏览器窗口。请在本机完成学校 SSO 登录后通过受认证通道更新会话状态。',
        error:
          '服务器模式（BB_RUNTIME_MODE=server）禁用本地浏览器交互登录；请从本机同步最新会话状态。',
      };
    }

    const finishFile = getFinishFile();
    const currentLoginFile = getLoginFile();
    await fs.unlink(finishFile).catch(() => {});
    const startedAt = new Date().toISOString();
    await writeJson(currentLoginFile, { status: 'opening', startedAt });

    let pid: number;
    try {
      pid = await launchWorker('_login');
    } catch (error) {
      const failed: LoginState = {
        status: 'failed',
        error: `无法启动登录程序（${errorMessage(error)}）。请重新加载已安装插件后重试。`,
      };
      await writeJson(currentLoginFile, failed);
      return failed;
    }

    for (let i = 0; i < 40; i++) {
      const state = await readJson<LoginState>(currentLoginFile, { status: 'opening' });
      if (state.pid === pid && state.status !== 'opening') {
        return state;
      }
      if (!isPidAlive(pid)) {
        const cfg = await config();
        const failed: LoginState = {
          status: 'failed',
          error:
            state.error ||
            `登录程序启动失败。请重新加载插件，并检查本机是否可用 ${browserLabel(cfg.browserChannel)}。`,
        };
        await writeJson(currentLoginFile, failed);
        return failed;
      }
      await pause(200);
    }

    return {
      status: 'opening' as const,
      pid,
      startedAt,
      message: '正在打开学校登录窗口。登录成功后会自动保存。',
    };
  } finally {
    await release();
  }
}

export async function finishLogin() {
  // Compatibility with older callers; successful login no longer needs this signal.
  const { login } = await loginProgress();
  if (!['opening', 'waiting'].includes(login.status)) {
    return login;
  }
  await fs.writeFile(getFinishFile(), 'finish');
  return {
    ...login,
    message: '正在自动检查登录，成功后自动保存。',
  };
}

export async function loginWorker(
  options: { headless?: boolean; timeoutMs?: number; pollMs?: number } = {},
): Promise<void> {
  if (isServerRuntime()) {
    await writeJson(getLoginFile(), {
      status: 'failed',
      runtimeMode: 'server',
      finishedAt: new Date().toISOString(),
      error: '服务器模式（BB_RUNTIME_MODE=server）禁用本地浏览器交互登录。',
    });
    return;
  }

  const release = await lock('login');
  let context: import('playwright').BrowserContext | undefined;
  const startedAt = new Date().toISOString();
  let channel: Config['browserChannel'] = 'msedge';
  const finishFile = getFinishFile();

  const update = (state: Partial<LoginState>) =>
    writeJson(getLoginFile(), {
      pid: process.pid,
      bootId,
      startedAt,
      ...state,
    });

  try {
    await update({ status: 'opening', message: '正在打开学校登录窗口。' });
    const cfg = await config();
    channel = cfg.browserChannel;
    const baseline = await readSessionState<SessionState>(
      { cookies: [], origins: [] },
      getStateFile(),
    );

    // Load Playwright lazily only inside local interactive login worker.
    const { chromium } = await import('playwright');
    context = await chromium.launchPersistentContext(
      path.join(getDataDir(), 'browser-profile'),
      {
        headless: options.headless ?? false,
        channel: cfg.browserChannel === 'chromium' ? undefined : cfg.browserChannel,
        acceptDownloads: false,
        viewport: null,
      },
    );

    await context.addCookies(relevantState(baseline, cfg.baseUrl).cookies);
    await update({
      status: 'waiting',
      message: '请在专用浏览器中完成学校登录；成功后自动保存并关闭窗口。',
    });

    const page = context.pages()[0] || (await context.newPage());
    await page.goto(cfg.baseUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(
      async () => {
        if (context?.pages().length) {
          await update({
            status: 'waiting',
            message: '学校页面暂时未加载成功，请在登录窗口重试或刷新。',
          });
        }
      },
    );

    const deadline = Date.now() + (options.timeoutMs ?? 15 * 60 * 1000);
    let nextCheck = 0;
    let ssoStarted = false;

    while (Date.now() < deadline) {
      if (!context.pages().length) {
        throw new Error('登录窗口已关闭，请重新连接。');
      }

      let ready = false;
      const expectedOrigin = new URL(cfg.baseUrl).origin;
      for (const candidate of context.pages()) {
        let sameOrigin = false;
        try {
          sameOrigin = new URL(candidate.url()).origin === expectedOrigin;
        } catch {
          sameOrigin = false;
        }
        if (!sameOrigin) {
          continue;
        }
        const logoutCount = await candidate
          .locator('a[href*="action=logout"]')
          .count()
          .catch(() => 0);
        if (logoutCount > 0) {
          ready = true;
          break;
        }
        if (!ssoStarted) {
          ssoStarted = await startSchoolSso(candidate, cfg.baseUrl).catch(() => false);
        }
      }

      const requested = Boolean(await fs.stat(finishFile).catch(() => undefined));
      if (requested) {
        await fs.unlink(finishFile).catch(() => {});
      }

      if ((ready || requested) && Date.now() >= nextCheck) {
        const result = await verifySession(context.request, cfg.baseUrl);
        if (result.authenticated) {
          const nextState = (await context.storageState({
            indexedDB: true,
          })) as unknown as SessionState;
          await saveSession(baseline, nextState, cfg.baseUrl, {
            browserState: true,
            renewed: true,
          });
          await update({
            status: 'completed',
            finishedAt: new Date().toISOString(),
            message: '已连接，登录会话已保存，可在其他聊天中复用。',
          });
          return;
        }
        await update({ status: 'waiting', message: result.message });
        nextCheck = Date.now() + 5_000;
      }

      await pause(options.pollMs ?? 1_000);
    }

    throw new Error('登录等待超过 15 分钟，请重新连接。');
  } catch (error) {
    await update({
      status: 'failed',
      error: formatLoginWorkerError(error, channel),
    });
  } finally {
    await fs.unlink(finishFile).catch(() => {});
    if (context) {
      try {
        await context.close();
        await clearBrowserCaches();
      } catch {
        console.error('关闭登录窗口或清理浏览器缓存失败。');
      }
    }
    await release();
  }
}
