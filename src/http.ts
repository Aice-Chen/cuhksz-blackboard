import {
  LoginRequired,
  type ProbedFileMetadata,
  type SessionState,
  type StoredCookie,
  type StoredOrigin,
} from './types.js';

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const PUBLIC_SUFFIX_DENYLIST = new Set([
  'edu.cn',
  'com.cn',
  'org.cn',
  'gov.cn',
  'ac.cn',
  'net.cn',
  'edu.hk',
  'com.hk',
  'org.hk',
  'gov.hk',
  'co.uk',
  'org.uk',
  'ac.uk',
]);

function isIpLiteral(hostname: string): boolean {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) {
    return true;
  }
  return hostname.includes(':') || hostname.startsWith('[');
}

export function defaultCookiePath(pathname: string): string {
  if (!pathname || !pathname.startsWith('/')) {
    return '/';
  }
  const lastSlash = pathname.lastIndexOf('/');
  if (lastSlash <= 0) {
    return '/';
  }
  return pathname.slice(0, lastSlash);
}

export function cookieDomainMatches(requestHostname: string, cookieDomain: string): boolean {
  const host = requestHostname.toLowerCase();
  const domain = cookieDomain.toLowerCase();
  if (!domain) {
    return false;
  }
  if (domain.startsWith('.')) {
    const bare = domain.slice(1);
    if (!bare) {
      return false;
    }
    if (host === bare) {
      return true;
    }
    return !isIpLiteral(host) && host.endsWith('.' + bare);
  }
  return host === domain;
}

export function cookiePathMatches(requestPathname: string, cookiePath: string): boolean {
  const reqPath = requestPathname || '/';
  const cPath = cookiePath || '/';
  if (reqPath === cPath) {
    return true;
  }
  if (cPath.endsWith('/')) {
    return reqPath.startsWith(cPath);
  }
  return reqPath.startsWith(cPath + '/');
}

function parseHttpDateSeconds(raw: string): number | null {
  const trimmed = raw.trim().replace(/^"|"$/g, '');
  if (!trimmed) {
    return null;
  }
  // Normalize RFC 850 / Netscape 2-digit hyphenated years if needed, e.g. 01-Jan-70 -> 01 Jan 1970
  const normalized = trimmed.replace(
    /^([A-Za-z]+,\s*\d{1,2})-([A-Za-z]{3})-(\d{2,4})\s+/,
    (_, prefix: string, month: string, year: string) => {
      const fullYear =
        year.length === 2 ? (Number(year) >= 70 ? `19${year}` : `20${year}`) : year;
      return `${prefix} ${month} ${fullYear} `;
    },
  );
  const parsed = Date.parse(normalized);
  if (Number.isNaN(parsed)) {
    return null;
  }
  return parsed / 1000;
}

function normalizeSameSite(raw?: string): 'Strict' | 'Lax' | 'None' {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'strict') {
    return 'Strict';
  }
  if (lower === 'none') {
    return 'None';
  }
  return 'Lax';
}

export type ParsedSetCookieAction =
  | { action: 'set'; cookie: StoredCookie }
  | { action: 'delete'; domain: string; path: string; name: string };

export function parseSetCookieHeader(
  header: string,
  requestUrl: URL,
  nowMs = Date.now(),
): ParsedSetCookieAction | null {
  const trimmed = header.trim();
  if (!trimmed) {
    return null;
  }
  const parts = trimmed.split(';');
  const firstPart = parts[0];
  const eqIndex = firstPart.indexOf('=');
  if (eqIndex <= 0) {
    return null;
  }

  const name = firstPart.slice(0, eqIndex).trim();
  const value = firstPart.slice(eqIndex + 1).trim();
  if (!name || /[\x00-\x1f\x7f]/.test(name) || /[\x00-\x1f\x7f]/.test(value)) {
    return null;
  }

  const reqHost = requestUrl.hostname.toLowerCase();
  let domain = reqHost;
  let cookiePath = defaultCookiePath(requestUrl.pathname);
  let httpOnly = false;
  let secure = false;
  let sameSite: 'Strict' | 'Lax' | 'None' = 'Lax';
  let hasMaxAge = false;
  let maxAgeSec = 0;
  let expiresSec: number | null = null;

  for (let i = 1; i < parts.length; i++) {
    const attr = parts[i].trim();
    if (!attr) {
      continue;
    }
    const attrEq = attr.indexOf('=');
    const attrName = (attrEq === -1 ? attr : attr.slice(0, attrEq)).trim().toLowerCase();
    const attrVal = attrEq === -1 ? '' : attr.slice(attrEq + 1).trim();

    switch (attrName) {
      case 'domain': {
        if (!attrVal) {
          break;
        }
        const cleanDomain = attrVal.replace(/^\.+/, '').toLowerCase();
        if (!cleanDomain) {
          return null;
        }
        if (isIpLiteral(reqHost)) {
          if (cleanDomain !== reqHost) {
            return null;
          }
          domain = reqHost;
        } else {
          if (reqHost !== cleanDomain && !reqHost.endsWith('.' + cleanDomain)) {
            return null;
          }
          if (
            reqHost !== cleanDomain &&
            (!cleanDomain.includes('.') || PUBLIC_SUFFIX_DENYLIST.has(cleanDomain))
          ) {
            return null;
          }
          domain = '.' + cleanDomain;
        }
        break;
      }
      case 'path': {
        if (attrVal && attrVal.startsWith('/')) {
          cookiePath = attrVal;
        }
        break;
      }
      case 'max-age': {
        if (/^-?\d+$/.test(attrVal)) {
          hasMaxAge = true;
          maxAgeSec = Number.parseInt(attrVal, 10);
        }
        break;
      }
      case 'expires': {
        const parsed = parseHttpDateSeconds(attrVal);
        if (parsed !== null) {
          expiresSec = parsed;
        }
        break;
      }
      case 'httponly': {
        httpOnly = true;
        break;
      }
      case 'secure': {
        secure = true;
        break;
      }
      case 'samesite': {
        sameSite = normalizeSameSite(attrVal);
        break;
      }
      default:
        break;
    }
  }

  const nowSec = nowMs / 1000;
  let finalExpires = -1;
  if (hasMaxAge) {
    if (maxAgeSec <= 0) {
      return { action: 'delete', domain, path: cookiePath, name };
    }
    finalExpires = nowSec + maxAgeSec;
  } else if (expiresSec !== null) {
    if (expiresSec <= nowSec) {
      return { action: 'delete', domain, path: cookiePath, name };
    }
    finalExpires = expiresSec;
  }

  return {
    action: 'set',
    cookie: {
      name,
      value,
      domain,
      path: cookiePath,
      expires: finalExpires,
      httpOnly,
      secure,
      sameSite,
    },
  };
}

function jarEntryKey(domain: string, cookiePath: string, name: string, partitionKey?: string): string {
  return JSON.stringify([domain.toLowerCase(), cookiePath || '/', name, partitionKey]);
}

function cloneOrigins(origins: readonly StoredOrigin[] | undefined): StoredOrigin[] {
  if (!Array.isArray(origins)) {
    return [];
  }
  return origins.map(origin => ({
    origin: origin.origin,
    localStorage: Array.isArray(origin.localStorage)
      ? origin.localStorage.map((item: { name: string; value: string }) => ({
          name: item.name,
          value: item.value,
        }))
      : [],
    ...(origin.indexedDB !== undefined
      ? { indexedDB: structuredClone(origin.indexedDB) }
      : {}),
  }));
}

interface CookieRecord {
  cookie: StoredCookie;
  order: number;
}

export class CookieJar {
  private readonly entries = new Map<string, CookieRecord>();
  private readonly origins: StoredOrigin[];
  private sequence = 0;
  private dirty = false;

  constructor(initialState?: Partial<SessionState>) {
    this.origins = cloneOrigins(initialState?.origins);
    const nowSec = Date.now() / 1000;
    for (const raw of initialState?.cookies ?? []) {
      if (!raw || typeof raw.name !== 'string' || typeof raw.domain !== 'string') {
        continue;
      }
      const expires = typeof raw.expires === 'number' && Number.isFinite(raw.expires) ? raw.expires : -1;
      // Session cookies use -1 or 0; positive timestamps in the past are already expired.
      if (expires > 0 && expires <= nowSec) {
        continue;
      }
      const normalized: StoredCookie = {
        name: raw.name,
        value: String(raw.value ?? ''),
        domain: raw.domain.toLowerCase(),
        path: raw.path || '/',
        expires: expires <= 0 ? -1 : expires,
        httpOnly: Boolean(raw.httpOnly),
        secure: Boolean(raw.secure),
        sameSite: normalizeSameSite(raw.sameSite),
        ...(raw.partitionKey !== undefined ? { partitionKey: raw.partitionKey } : {}),
      };
      const key = jarEntryKey(
        normalized.domain,
        normalized.path,
        normalized.name,
        normalized.partitionKey,
      );
      this.entries.set(key, { cookie: normalized, order: this.sequence++ });
    }
  }

  isDirty(): boolean {
    return this.dirty;
  }

  markClean(): void {
    this.dirty = false;
  }

  private pruneExpired(nowSec = Date.now() / 1000): void {
    for (const [key, entry] of this.entries) {
      if (entry.cookie.expires > 0 && entry.cookie.expires <= nowSec) {
        this.entries.delete(key);
        this.dirty = true;
      }
    }
  }

  setCookiesFromHeaders(
    requestUrl: string | URL,
    setCookieHeaders: readonly string[],
    nowMs = Date.now(),
  ): boolean {
    if (!setCookieHeaders.length) {
      return false;
    }
    const url = typeof requestUrl === 'string' ? new URL(requestUrl) : requestUrl;
    const isHttps = url.protocol === 'https:';
    let changed = false;

    for (const header of setCookieHeaders) {
      const parsed = parseSetCookieHeader(header, url, nowMs);
      if (!parsed) {
        continue;
      }
      if (parsed.action === 'delete') {
        const key = jarEntryKey(parsed.domain, parsed.path, parsed.name);
        const existing = this.entries.get(key);
        if (existing) {
          if (existing.cookie.secure && !isHttps) {
            continue;
          }
          this.entries.delete(key);
          changed = true;
        }
        continue;
      }

      const incoming = parsed.cookie;
      if (incoming.secure && !isHttps) {
        // Non-HTTPS origins cannot set or overwrite Secure cookies.
        continue;
      }
      const key = jarEntryKey(incoming.domain, incoming.path, incoming.name, incoming.partitionKey);
      const existing = this.entries.get(key);
      if (existing?.cookie.secure && !isHttps) {
        continue;
      }
      const sameValue =
        existing &&
        existing.cookie.value === incoming.value &&
        existing.cookie.expires === incoming.expires &&
        existing.cookie.httpOnly === incoming.httpOnly &&
        existing.cookie.secure === incoming.secure &&
        existing.cookie.sameSite === incoming.sameSite;
      this.entries.set(key, {
        cookie: incoming,
        order: existing ? existing.order : this.sequence++,
      });
      if (!sameValue) {
        changed = true;
      }
    }

    if (changed) {
      this.dirty = true;
    }
    return changed;
  }

  matchingCookies(requestUrl: string | URL, nowMs = Date.now()): StoredCookie[] {
    const url = typeof requestUrl === 'string' ? new URL(requestUrl) : requestUrl;
    const nowSec = nowMs / 1000;
    this.pruneExpired(nowSec);

    const isHttps = url.protocol === 'https:';
    const matches: CookieRecord[] = [];
    for (const record of this.entries.values()) {
      const c = record.cookie;
      if (c.secure && !isHttps) {
        continue;
      }
      if (c.expires > 0 && c.expires <= nowSec) {
        continue;
      }
      if (!cookieDomainMatches(url.hostname, c.domain)) {
        continue;
      }
      if (!cookiePathMatches(url.pathname || '/', c.path)) {
        continue;
      }
      matches.push(record);
    }

    matches.sort((a, b) => b.cookie.path.length - a.cookie.path.length || a.order - b.order);
    return matches.map(record => ({ ...record.cookie }));
  }

  getCookieHeader(requestUrl: string | URL, nowMs = Date.now()): string {
    return this.matchingCookies(requestUrl, nowMs)
      .map(cookie => `${cookie.name}=${cookie.value}`)
      .join('; ');
  }

  toStorageState(nowMs = Date.now()): SessionState {
    this.pruneExpired(nowMs / 1000);
    const cookies = [...this.entries.values()]
      .sort((a, b) => a.order - b.order)
      .map(record => ({ ...record.cookie }));
    return {
      cookies,
      origins: cloneOrigins(this.origins),
    };
  }
}

function headersToRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

export class HttpResponse {
  private readonly raw: Response;
  private readonly finalUrl: string;
  private readonly headerMap: Record<string, string>;
  private readonly capturedSetCookies: string[];
  private bodyBufferPromise?: Promise<Buffer>;
  private consumed = false;

  constructor(raw: Response, finalUrl: string, capturedSetCookies: string[]) {
    this.raw = raw;
    this.finalUrl = finalUrl;
    this.headerMap = headersToRecord(raw.headers);
    this.capturedSetCookies = capturedSetCookies;
  }

  status(): number {
    return this.raw.status;
  }

  ok(): boolean {
    return this.raw.status >= 200 && this.raw.status < 300;
  }

  url(): string {
    return this.finalUrl;
  }

  headers(): Record<string, string> {
    return { ...this.headerMap };
  }

  rawHeaders(): Headers {
    return this.raw.headers;
  }

  setCookies(): string[] {
    return [...this.capturedSetCookies];
  }

  async body(): Promise<Buffer> {
    if (!this.bodyBufferPromise) {
      this.consumed = true;
      this.bodyBufferPromise = this.raw.arrayBuffer().then(ab => Buffer.from(ab));
    }
    return this.bodyBufferPromise;
  }

  async text(): Promise<string> {
    const buf = await this.body();
    return buf.toString('utf8');
  }

  async json<T = unknown>(): Promise<T> {
    const txt = await this.text();
    return JSON.parse(txt) as T;
  }

  async dispose(): Promise<void> {
    if (!this.consumed && !this.raw.bodyUsed) {
      this.consumed = true;
      await this.raw.body?.cancel().catch(() => {});
    }
  }
}

export interface HttpStreamResponse {
  status: number;
  ok: boolean;
  url: string;
  headers: Headers;
  stream: ReadableStream<Uint8Array> | null;
  cancel: () => Promise<void>;
}

export type RedirectHook = (
  nextUrl: URL,
  status: number,
  hop: number,
  previousUrl: URL,
) => void | Promise<void>;

export interface HttpRequestOptions {
  headers?: Record<string, string>;
  timeout?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
  beforeRedirect?: RedirectHook;
  requireRedirectLocation?: boolean;
}

export interface HttpPostOptions extends HttpRequestOptions {
  data?: string | Buffer | Uint8Array | URLSearchParams | Record<string, unknown>;
  form?: Record<string, string> | URLSearchParams;
}

export interface HttpStreamOptions extends HttpRequestOptions {}

export interface ProbeFileOptions {
  baseUrl?: string;
  allowCrossOrigin?: boolean;
  timeout?: number;
  maxRedirects?: number;
  signal?: AbortSignal;
}

export interface CookieJarHttpClientOptions {
  storageState?: Partial<SessionState>;
  userAgent?: string;
  timeoutMs?: number;
  maxRedirects?: number;
}

export function extractDispositionFileName(disposition: string | null): string | null {
  if (!disposition) {
    return null;
  }
  const starMatch = disposition.match(/filename\*\s*=\s*(?:UTF-8'[^']*')?([^;]+)/i)?.[1];
  if (starMatch) {
    const cleaned = starMatch.trim().replace(/^"|"$/g, '');
    try {
      const decoded = decodeURIComponent(cleaned).normalize('NFC');
      const base = decoded.split(/[/\\]/).pop()?.replace(/[\x00-\x1f\x7f]/g, '').trim();
      if (base) {
        return base;
      }
    } catch {
      // Fall through to plain filename parameter if percent-encoding is malformed.
    }
  }
  const plainMatch = disposition.match(/filename\s*=\s*(?:"((?:\\.|[^"])*)"|([^;]+))/i);
  if (plainMatch) {
    const raw = (plainMatch[1] ?? plainMatch[2] ?? '').replace(/\\(.)/g, '$1').trim();
    const base = raw.normalize('NFC').split(/[/\\]/).pop()?.replace(/[\x00-\x1f\x7f]/g, '').trim();
    if (base) {
      return base;
    }
  }
  return null;
}

function extractUrlPathFileName(targetUrl: string): string | null {
  try {
    const u = new URL(targetUrl);
    const segments = u.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      return null;
    }
    const last = segments[segments.length - 1];
    try {
      return decodeURIComponent(last).normalize('NFC').trim() || null;
    } catch {
      return last.normalize('NFC').trim() || null;
    }
  } catch {
    return null;
  }
}

function parseSizeFromHeaders(status: number, headers: Headers): number | null {
  if (status === 206 || status === 416) {
    const contentRange = headers.get('content-range');
    const totalMatch = contentRange?.match(/\bbytes\s+(?:\d+-\d+|\*)\/(\d+)\b/i);
    if (totalMatch) {
      const total = Number(totalMatch[1]);
      return Number.isSafeInteger(total) && total >= 0 ? total : null;
    }
  }
  if (headers.get('content-encoding')) {
    return null;
  }
  const contentLength = headers.get('content-length');
  if (!contentLength || !/^\d+$/.test(contentLength.trim())) {
    return null;
  }
  const parsed = Number(contentLength.trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function isLoginRedirectTarget(url: URL): boolean {
  return /\/webapps\/login|\/cas\/login|\/adfs\//i.test(url.pathname + url.search);
}

function buildSignal(timeoutMs: number | undefined, external?: AbortSignal): AbortSignal | undefined {
  const signals: AbortSignal[] = [];
  if (typeof timeoutMs === 'number' && timeoutMs > 0) {
    signals.push(AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs))));
  }
  if (external) {
    signals.push(external);
  }
  if (signals.length === 0) {
    return undefined;
  }
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

export class CookieJarHttpClient {
  public readonly jar: CookieJar;
  public readonly userAgent: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxRedirects: number;
  private disposed = false;

  constructor(options: CookieJarHttpClientOptions = {}) {
    this.jar = new CookieJar(options.storageState);
    this.userAgent = options.userAgent || DEFAULT_USER_AGENT;
    this.defaultTimeoutMs = options.timeoutMs ?? 30_000;
    this.defaultMaxRedirects = options.maxRedirects ?? 12;
  }

  isDirty(): boolean {
    return this.jar.isDirty();
  }

  markClean(): void {
    this.jar.markClean();
  }

  getCookieHeader(url: string | URL): string {
    return this.jar.getCookieHeader(url);
  }

  async storageState(): Promise<SessionState> {
    return this.jar.toStorageState();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  private async executeHopLoop(
    method: string,
    initialUrl: string,
    body: BodyInit | undefined,
    options: HttpRequestOptions = {},
  ): Promise<{ raw: Response; finalUrl: string; capturedSetCookies: string[] }> {
    if (this.disposed) {
      throw new Error('HTTP 客户端已关闭。');
    }

    const maxRedirects = options.maxRedirects ?? this.defaultMaxRedirects;
    if (!Number.isInteger(maxRedirects) || maxRedirects < 0) {
      throw new Error('maxRedirects 必须是非负整数。');
    }

    const timeoutMs = options.timeout ?? this.defaultTimeoutMs;
    const deadline = timeoutMs > 0 ? Date.now() + timeoutMs : undefined;

    let currentUrl = new URL(initialUrl);
    if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
      throw new Error(`不支持的请求协议：${currentUrl.protocol}`);
    }

    let currentMethod = method.toUpperCase();
    let currentBody = body;
    let baseHeaders = { ...(options.headers ?? {}) };
    const allSetCookies: string[] = [];

    for (let hop = 0; ; hop++) {
      const remainingMs =
        deadline !== undefined ? Math.max(1, deadline - Date.now()) : undefined;
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error('HTTP 请求超时。');
      }

      const hopHeaders = new Headers();
      hopHeaders.set('user-agent', this.userAgent);
      let callerProvidedCookie = false;
      for (const [k, v] of Object.entries(baseHeaders)) {
        if (v === undefined) {
          continue;
        }
        if (k.toLowerCase() === 'cookie') {
          callerProvidedCookie = true;
        }
        hopHeaders.set(k, v);
      }

      if (!callerProvidedCookie) {
        const cookieHeader = this.jar.getCookieHeader(currentUrl);
        if (cookieHeader) {
          hopHeaders.set('cookie', cookieHeader);
        }
      }

      const raw = await fetch(currentUrl.href, {
        method: currentMethod,
        headers: hopHeaders,
        body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
        redirect: 'manual',
        signal: buildSignal(remainingMs, options.signal),
      });

      const hopSetCookies = raw.headers.getSetCookie();
      if (hopSetCookies.length > 0) {
        this.jar.setCookiesFromHeaders(currentUrl, hopSetCookies);
        allSetCookies.push(...hopSetCookies);
      }

      if (!REDIRECT_STATUSES.has(raw.status) || maxRedirects === 0) {
        return {
          raw,
          finalUrl: currentUrl.href,
          capturedSetCookies: allSetCookies,
        };
      }

      const location = raw.headers.get('location');
      if (!location) {
        if (options.requireRedirectLocation) {
          await raw.body?.cancel().catch(() => {});
          throw new Error('重定向响应缺少 Location 目标。');
        }
        return {
          raw,
          finalUrl: currentUrl.href,
          capturedSetCookies: allSetCookies,
        };
      }

      await raw.body?.cancel().catch(() => {});
      if (hop >= maxRedirects) {
        throw new Error(`重定向次数超过上限（${maxRedirects} 跳）。`);
      }

      const nextUrl = new URL(location, currentUrl);
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        throw new Error(`重定向到不支持的协议：${nextUrl.protocol}`);
      }

      if (options.beforeRedirect) {
        await options.beforeRedirect(nextUrl, raw.status, hop + 1, currentUrl);
      }

      const crossOrigin = nextUrl.origin !== currentUrl.origin;
      if (crossOrigin) {
        const sanitized: Record<string, string> = {};
        for (const [k, v] of Object.entries(baseHeaders)) {
          const lower = k.toLowerCase();
          if (
            lower === 'cookie' ||
            lower === 'authorization' ||
            lower === 'proxy-authorization' ||
            lower === 'host' ||
            lower === 'referer'
          ) {
            continue;
          }
          sanitized[k] = v;
        }
        baseHeaders = sanitized;
      }

      if (
        (raw.status === 303 && currentMethod !== 'HEAD') ||
        ((raw.status === 301 || raw.status === 302) && currentMethod === 'POST')
      ) {
        currentMethod = 'GET';
        currentBody = undefined;
        const withoutBodyHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(baseHeaders)) {
          const lower = k.toLowerCase();
          if (lower === 'content-type' || lower === 'content-length') {
            continue;
          }
          withoutBodyHeaders[k] = v;
        }
        baseHeaders = withoutBodyHeaders;
      }

      currentUrl = nextUrl;
    }
  }

  async get(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
    const { raw, finalUrl, capturedSetCookies } = await this.executeHopLoop(
      'GET',
      url,
      undefined,
      options,
    );
    return new HttpResponse(raw, finalUrl, capturedSetCookies);
  }

  async head(url: string, options: HttpRequestOptions = {}): Promise<HttpResponse> {
    const { raw, finalUrl, capturedSetCookies } = await this.executeHopLoop(
      'HEAD',
      url,
      undefined,
      options,
    );
    return new HttpResponse(raw, finalUrl, capturedSetCookies);
  }

  async requestSingleHop(
    url: string,
    options: Omit<HttpRequestOptions, 'maxRedirects'> & { method?: string } = {},
  ): Promise<HttpResponse> {
    const { method = 'GET', ...rest } = options;
    const { raw, finalUrl, capturedSetCookies } = await this.executeHopLoop(method, url, undefined, {
      ...rest,
      maxRedirects: 0,
    });
    return new HttpResponse(raw, finalUrl, capturedSetCookies);
  }

  async post(url: string, options: HttpPostOptions = {}): Promise<HttpResponse> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    const hasContentType = Object.keys(headers).some(k => k.toLowerCase() === 'content-type');
    let payload: BodyInit | undefined;

    if (options.form !== undefined) {
      const params =
        options.form instanceof URLSearchParams
          ? options.form
          : new URLSearchParams(options.form);
      payload = params.toString();
      if (!hasContentType) {
        headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
      }
    } else if (options.data !== undefined) {
      if (typeof options.data === 'string') {
        payload = options.data;
      } else if (options.data instanceof URLSearchParams) {
        payload = options.data.toString();
        if (!hasContentType) {
          headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
        }
      } else if (Buffer.isBuffer(options.data) || options.data instanceof Uint8Array) {
        payload = Buffer.from(options.data);
      } else {
        payload = JSON.stringify(options.data);
        if (!hasContentType) {
          headers['content-type'] = 'application/json;charset=UTF-8';
        }
      }
    }

    const { raw, finalUrl, capturedSetCookies } = await this.executeHopLoop('POST', url, payload, {
      ...options,
      headers,
    });
    return new HttpResponse(raw, finalUrl, capturedSetCookies);
  }

  async postForm(
    url: string,
    form: Record<string, string> | URLSearchParams,
    options: HttpRequestOptions = {},
  ): Promise<HttpResponse> {
    return this.post(url, { ...options, form });
  }

  async postDwr(
    url: string,
    body: string,
    options: HttpRequestOptions & { referer?: string } = {},
  ): Promise<HttpResponse> {
    const { referer, headers, ...rest } = options;
    return this.post(url, {
      ...rest,
      data: body,
      headers: {
        'content-type': 'text/plain',
        ...(referer ? { referer } : {}),
        ...(headers ?? {}),
      },
    });
  }

  async getText(
    url: string,
    options: HttpRequestOptions = {},
  ): Promise<{ status: number; ok: boolean; url: string; headers: Record<string, string>; text: string }> {
    const response = await this.get(url, options);
    try {
      const text = await response.text();
      return {
        status: response.status(),
        ok: response.ok(),
        url: response.url(),
        headers: response.headers(),
        text,
      };
    } finally {
      await response.dispose();
    }
  }

  async getJson<T = unknown>(
    url: string,
    options: HttpRequestOptions = {},
  ): Promise<{ status: number; ok: boolean; url: string; headers: Record<string, string>; data: T }> {
    const response = await this.get(url, options);
    try {
      const data = await response.json<T>();
      return {
        status: response.status(),
        ok: response.ok(),
        url: response.url(),
        headers: response.headers(),
        data,
      };
    } finally {
      await response.dispose();
    }
  }

  async getStream(url: string, options: HttpStreamOptions = {}): Promise<HttpStreamResponse> {
    const { raw, finalUrl } = await this.executeHopLoop('GET', url, undefined, options);
    return {
      status: raw.status,
      ok: raw.status >= 200 && raw.status < 300,
      url: finalUrl,
      headers: raw.headers,
      stream: raw.body,
      cancel: async () => {
        await raw.body?.cancel().catch(() => {});
      },
    };
  }

  async probeFileUrl(url: string, options: ProbeFileOptions = {}): Promise<ProbedFileMetadata> {
    if (this.disposed) {
      throw new Error('HTTP 客户端已关闭。');
    }

    const initialUrl = options.baseUrl ? new URL(url, options.baseUrl) : new URL(url);
    const expectedOrigin = options.baseUrl ? new URL(options.baseUrl).origin : initialUrl.origin;
    if (!options.allowCrossOrigin && initialUrl.origin !== expectedOrigin) {
      throw new Error('只允许探测同源 Blackboard 文件地址。');
    }

    const maxRedirects = options.maxRedirects ?? this.defaultMaxRedirects;
    const timeoutMs = options.timeout ?? 20_000;
    const deadline = Date.now() + timeoutMs;

    let currentUrl = initialUrl;
    let redirected = false;

    const sendSingleProbeHop = async (
      target: URL,
      method: 'HEAD' | 'GET',
      extraHeaders?: Record<string, string>,
    ): Promise<{ raw: Response; abortSocket: () => void }> => {
      const remaining = Math.max(1, deadline - Date.now());
      if (Date.now() >= deadline) {
        throw new Error('探测文件元数据超时。');
      }
      const abortController = new AbortController();
      const headers = new Headers();
      headers.set('user-agent', this.userAgent);
      const cookieHeader = this.jar.getCookieHeader(target);
      if (cookieHeader) {
        headers.set('cookie', cookieHeader);
      }
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) {
          headers.set(k, v);
        }
      }
      const signal = buildSignal(
        remaining,
        options.signal
          ? AbortSignal.any([options.signal, abortController.signal])
          : abortController.signal,
      );
      const raw = await fetch(target.href, {
        method,
        headers,
        redirect: 'manual',
        signal,
      });
      const setCookies = raw.headers.getSetCookie();
      if (setCookies.length > 0) {
        this.jar.setCookiesFromHeaders(target, setCookies);
      }
      return {
        raw,
        abortSocket: () => abortController.abort(),
      };
    };

    for (let hop = 0; ; hop++) {
      let usedMethod: 'HEAD' | 'GET' = 'HEAD';
      let { raw, abortSocket } = await sendSingleProbeHop(currentUrl, 'HEAD');

      if (raw.status === 405 || raw.status === 501) {
        await raw.body?.cancel().catch(() => {});
        usedMethod = 'GET';
        ({ raw, abortSocket } = await sendSingleProbeHop(currentUrl, 'GET', {
          Range: 'bytes=0-0',
        }));
      }

      if (REDIRECT_STATUSES.has(raw.status)) {
        const location = raw.headers.get('location');
        if (usedMethod === 'GET') {
          abortSocket();
        }
        await raw.body?.cancel().catch(() => {});
        if (!location) {
          throw new Error('文件探测重定向缺少 Location 目标。');
        }
        if (hop >= maxRedirects) {
          throw new Error(`文件探测重定向次数超过上限（${maxRedirects} 跳）。`);
        }
        const nextUrl = new URL(location, currentUrl);
        if (isLoginRedirectTarget(nextUrl)) {
          throw new LoginRequired();
        }
        if (!options.allowCrossOrigin && nextUrl.origin !== expectedOrigin) {
          throw new Error('文件地址跳转到外部站点，已停止探测。');
        }
        redirected = true;
        currentUrl = nextUrl;
        continue;
      }

      const status = raw.status;
      const responseHeaders = raw.headers;
      if (usedMethod === 'GET' && status === 200) {
        // Server ignored Range and started streaming full body (including chunked streams
        // without Content-Length); abort the socket first so body.cancel() never blocks draining.
        abortSocket();
        await raw.body?.cancel().catch(() => {});
      } else if (usedMethod !== 'HEAD') {
        await raw.body?.cancel().catch(() => {});
      }

      if (status === 401 || isLoginRedirectTarget(currentUrl)) {
        throw new LoginRequired();
      }
      if (status === 403) {
        throw new Error('服务器拒绝访问该文件（HTTP 403）。');
      }
      if (status !== 200 && status !== 206 && status !== 416) {
        throw new Error(`探测文件元数据失败（HTTP ${status}）。`);
      }

      const rawMime = responseHeaders.get('content-type');
      const mimeType = rawMime ? rawMime.split(';')[0].trim().toLowerCase() || null : null;
      const fileName =
        extractDispositionFileName(responseHeaders.get('content-disposition')) ??
        extractUrlPathFileName(currentUrl.href);
      const sizeBytes = parseSizeFromHeaders(status, responseHeaders);
      const etag = responseHeaders.get('etag') || null;
      const lastModified = responseHeaders.get('last-modified') || null;

      return {
        url: initialUrl.href,
        finalUrl: currentUrl.href,
        redirected,
        fileName,
        mimeType,
        sizeBytes,
        etag,
        lastModified,
      };
    }
  }
}
