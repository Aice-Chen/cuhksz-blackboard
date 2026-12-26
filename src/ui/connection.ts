import { App, applyDocumentTheme, applyHostStyleVariables, type McpUiHostContext } from '@modelcontextprotocol/ext-apps';

type Login = { status: string; message?: string; error?: string };
type Snapshot = { login?: Login; connection?: string; authenticated?: boolean; message?: string; savedAt?: string | null; site?: string };
const app = new App({ name: 'Blackboard 账户连接', version: '0.2.2' });
const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const connect = el<HTMLButtonElement>('connect');
const refreshButton = el<HTMLButtonElement>('refresh');
let snapshot: Snapshot = {};
let busy = true;
let verified = false;
let timer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
const waiting = () => ['opening', 'waiting'].includes(snapshot.login?.status ?? '');

function render() {
  const state = waiting() ? snapshot.login!.status : snapshot.connection ?? 'checking';
  const labels: Record<string, string> = { connected: '已连接', not_connected: '尚未连接', expired: '需要重新登录', unavailable: '暂时无法验证', opening: '正在打开登录窗口', waiting: '等待学校登录', checking: '正在检查连接' };
  el('card').dataset.state = state;
  el('status').textContent = labels[state] ?? '尚未连接';
  el('message').textContent = waiting() ? snapshot.login!.message ?? '请在学校窗口完成登录，成功后自动保存。' : snapshot.message ?? '正在检查本机保存的会话。';
  if (!waiting() && snapshot.login?.status === 'failed' && snapshot.connection === 'not_connected') {
    el('card').dataset.state = 'failed';
    el('message').textContent = snapshot.login.error ?? '连接未完成，请重试。';
  }
  if (snapshot.site) el('site').textContent = new URL(snapshot.site).host;
  el('saved').textContent = snapshot.savedAt ? new Date(snapshot.savedAt).toLocaleString('zh-CN', { hour12: false }) : '尚未保存';
  connect.textContent = waiting() ? '登录窗口已打开' : snapshot.authenticated ? '已连接' : snapshot.savedAt ? '重新连接' : '连接账户';
  connect.disabled = busy || waiting() || !!snapshot.authenticated;
  refreshButton.disabled = busy;
  refreshButton.textContent = busy ? '正在检查…' : '刷新状态';
}
function error(message?: string) {
  el('error').hidden = !message;
  el('error').textContent = message ?? '';
}
function parseToolPayload<T>(result: {
  structuredContent?: unknown;
  content?: Array<{ type: string; text?: string }>;
}): T | undefined {
  if (result.structuredContent !== undefined) {
    return result.structuredContent as T;
  }
  const textBlock = result.content?.find(c => c.type === 'text' && typeof c.text === 'string');
  if (!textBlock?.text) {
    return undefined;
  }
  try {
    return JSON.parse(textBlock.text) as T;
  } catch {
    return undefined;
  }
}

async function call<T>(name: string): Promise<T> {
  const result = await app.callServerTool({ name, arguments: {} });
  if (result.isError) throw new Error(result.content.filter(c => c.type === 'text').map(c => c.text).join('\n') || '操作未完成，请重试。');
  const payload = parseToolPayload<T>(result);
  if (payload === undefined) throw new Error('未能解析服务返回状态。');
  return payload;
}
function schedule() {
  clearTimeout(timer);
  if (disposed || !waiting()) return;
  timer = setTimeout(async () => {
    try {
      const previous = snapshot.login?.status;
      snapshot = { ...snapshot, ...await call<Snapshot>('login_progress') };
      if (snapshot.login?.status === 'completed' && previous !== 'completed') {
        snapshot = { ...snapshot, connection: 'connected', authenticated: true, message: snapshot.login.message };
        verified = true;
      }
      render(); error();
    } catch (e) { error((e as Error).message); }
    schedule();
  }, 1200);
}
async function refresh() {
  busy = true; render(); error();
  try { snapshot = await call<Snapshot>('auth_status'); verified = true; }
  catch (e) { error((e as Error).message); }
  finally { busy = false; render(); schedule(); }
}
connect.addEventListener('click', async () => {
  busy = true; render(); error();
  try {
    const login = await call<Login>('begin_login');
    snapshot = { ...snapshot, login, authenticated: login.status === 'completed', connection: login.status === 'completed' ? 'connected' : 'not_connected', message: login.message };
    if (login.status === 'completed') snapshot = { ...snapshot, ...await call<Snapshot>('login_progress'), login };
  } catch (e) { error((e as Error).message); }
  finally { busy = false; render(); schedule(); }
});
refreshButton.addEventListener('click', () => void refresh());
function hostContext(ctx?: Partial<McpUiHostContext>) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx?.safeAreaInsets) for (const side of ['top', 'right', 'bottom', 'left'] as const)
    document.documentElement.style.setProperty(`--safe-${side}`, `${ctx.safeAreaInsets[side]}px`);
}
app.onhostcontextchanged = hostContext;
app.ontoolresult = result => {
  const initial = parseToolPayload<Snapshot>(result);
  if (!verified && initial?.login) { snapshot = initial; render(); }
};
app.onteardown = async () => { disposed = true; clearTimeout(timer); return {}; };
await app.connect();
hostContext(app.getHostContext());
await refresh();
