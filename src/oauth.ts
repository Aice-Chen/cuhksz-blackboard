import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
  TooManyRequestsError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  decryptSessionPayload,
  encryptSessionPayload,
  getDataDir,
  hash,
  readJson,
  writeJson,
  type EncryptedEnvelopeV1,
} from './store.js';
import { withSerial } from './concurrency.js';

export const DEFAULT_ALLOWED_GITHUB_ID = '271051905';
export const DEFAULT_ALLOWED_GITHUB_LOGIN = 'aice-chen';
export const DEFAULT_MAX_CLIENTS = 64;
export const DEFAULT_MAX_PENDING_AUTHORIZATIONS = 128;
export const DEFAULT_PENDING_AUTH_TTL_SECONDS = 10 * 60;
export const DEFAULT_MAX_AUTH_CODES = 128;
export const DEFAULT_AUTH_CODE_TTL_SECONDS = 5 * 60;
export const DEFAULT_ACCESS_TOKEN_TTL_SECONDS = 60 * 60;
export const DEFAULT_REFRESH_TOKEN_TTL_SECONDS = 90 * 24 * 60 * 60;
export const DEFAULT_MAX_REFRESH_TOKENS = 128;
export const DEFAULT_REFRESH_TOKEN_GRACE_SECONDS = 30;
export const DEFAULT_MAX_REFRESH_GRACE_ENTRIES = 64;

export interface HttpResponseLike {
  setHeader(name: string, value: string): unknown;
  status(code: number): {
    json(body: unknown): unknown;
    send(body: string): unknown;
  };
  redirect(status: number, url: string): void;
}

export interface HttpRequestLike {
  query?: Record<string, unknown>;
}

export interface OwnerGitHubOAuthOptions {
  baseUrl?: string;
  githubClientId?: string;
  githubClientSecret?: string;
  jwtSigningKey?: string;
  encryptionSecret?: string;
  allowedGitHubId?: string;
  allowedGitHubLogin?: string;
  githubOAuthBaseUrl?: string;
  githubApiBaseUrl?: string;
  dataDir?: string;
  maxClients?: number;
  maxPendingAuthorizations?: number;
  pendingAuthTtlSeconds?: number;
  maxAuthCodes?: number;
  authCodeTtlSeconds?: number;
  accessTokenTtlSeconds?: number;
  refreshTokenTtlSeconds?: number;
  refreshTokenGraceSeconds?: number;
  maxRefreshTokens?: number;
  now?: () => number;
}

interface PersistedClientRecord {
  client: OAuthClientInformationFull;
  registeredAt: number;
}

interface PersistedClientsPayload {
  v: 1;
  clients: PersistedClientRecord[];
}

interface PersistedRefreshTokenRecord {
  tokenHash: string;
  clientId: string;
  scopes: string[];
  resource: string;
  githubId: string;
  githubLogin: string;
  issuedAt: number;
  expiresAt: number;
}

interface PersistedTokensPayload {
  v: 1;
  refreshTokens: PersistedRefreshTokenRecord[];
}

interface PendingAuthorization {
  clientId: string;
  redirectUri: string;
  clientState?: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  createdAt: number;
  expiresAt: number;
}

interface AuthorizationCodeRecord {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: string[];
  resource: string;
  githubId: string;
  githubLogin: string;
  createdAt: number;
  expiresAt: number;
  challenged: boolean;
}

interface RotatedRefreshGraceEntry {
  oldTokenHash: string;
  newTokenHash: string;
  clientId: string;
  scopes: string[];
  audience: string;
  accessTokenJti: string;
  accessTokenExp: number;
  tokens: OAuthTokens;
  expiresAtMs: number;
}

function isEncryptedEnvelope(value: unknown): value is EncryptedEnvelopeV1 {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>).encrypted === true
  );
}

export function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('BASE_URL 不能为空。');
  }
  const parsed = new URL(trimmed);
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`BASE_URL 协议不受支持：${parsed.protocol}`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('BASE_URL 不能包含凭据、查询参数或片段标识符。');
  }
  return parsed.href.replace(/\/+$/, '');
}

export function comparableResourceUrl(raw: string | URL): string {
  const text = typeof raw === 'string' ? raw : raw.href;
  const hashIndex = text.indexOf('#');
  return (hashIndex === -1 ? text : text.slice(0, hashIndex)).replace(/\/$/, '');
}

export function validateOAuthRedirectUri(rawUri: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUri);
  } catch {
    throw new InvalidClientMetadataError('redirect_uris 包含无效的 URL。');
  }

  if (parsed.username || parsed.password) {
    throw new InvalidClientMetadataError('redirect_uris 不能包含内嵌凭据。');
  }
  if (parsed.hash) {
    throw new InvalidClientMetadataError('redirect_uris 不能包含 URL 片段（#）。');
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    throw new InvalidClientMetadataError('redirect_uris 缺少有效主机名。');
  }

  if (parsed.protocol === 'https:') {
    return parsed.href;
  }

  if (parsed.protocol === 'http:' && (host === '127.0.0.1' || host === 'localhost')) {
    return parsed.href;
  }

  throw new InvalidClientMetadataError(
    'redirect_uris 仅允许 https:// 地址或主机名为 127.0.0.1 / localhost 的环回 http:// 地址。',
  );
}

function queryStringParam(query: Record<string, unknown> | undefined, key: string): string | undefined {
  const raw = query?.[key];
  if (typeof raw === 'string') {
    return raw;
  }
  return undefined;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const digestB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(digestA, digestB) && a.length === b.length;
}

export class OwnerGitHubOAuthProvider implements OAuthServerProvider {
  public readonly baseUrl: string;
  public readonly issuerUrl: URL;
  public readonly mcpResourceUrl: URL;
  public readonly callbackUrl: URL;
  public readonly allowedGitHubId: string;
  public readonly allowedGitHubLogin: string;
  public readonly clientsStore: OAuthRegisteredClientsStore;

  private readonly githubClientId: string;
  private readonly githubClientSecret: string;
  private readonly jwtSecretBytes: Uint8Array;
  private readonly encryptionSecret: string;
  private readonly githubOAuthBaseUrl: string;
  private readonly githubApiBaseUrl: string;
  private readonly explicitDataDir?: string;
  private readonly maxClients: number;
  private readonly maxPendingAuthorizations: number;
  private readonly pendingAuthTtlSeconds: number;
  private readonly maxAuthCodes: number;
  private readonly authCodeTtlSeconds: number;
  private readonly accessTokenTtlSeconds: number;
  private readonly refreshTokenTtlSeconds: number;
  private readonly refreshTokenGraceSeconds: number;
  private readonly maxRefreshTokens: number;
  private readonly now: () => number;

  private loadedDir?: string;
  private readonly clients = new Map<string, PersistedClientRecord>();
  private readonly refreshTokens = new Map<string, PersistedRefreshTokenRecord>();
  private readonly rotatedRefreshGrace = new Map<string, RotatedRefreshGraceEntry>();
  private readonly pendingAuthorizations = new Map<string, PendingAuthorization>();
  private readonly authCodes = new Map<string, AuthorizationCodeRecord>();
  private readonly revokedAccessJtis = new Map<string, number>();

  constructor(options: OwnerGitHubOAuthOptions = {}) {
    const rawBaseUrl = options.baseUrl ?? process.env.BASE_URL ?? '';
    this.baseUrl = normalizeBaseUrl(rawBaseUrl);
    this.issuerUrl = new URL(this.baseUrl);
    this.mcpResourceUrl = new URL('/mcp', this.issuerUrl);
    this.callbackUrl = new URL('/auth/callback', this.issuerUrl);

    this.githubClientId = (options.githubClientId ?? process.env.GITHUB_CLIENT_ID ?? '').trim();
    this.githubClientSecret = (
      options.githubClientSecret ??
      process.env.GITHUB_CLIENT_SECRET ??
      ''
    ).trim();
    const jwtKey = (options.jwtSigningKey ?? process.env.JWT_SIGNING_KEY ?? '').trim();
    this.encryptionSecret = (
      options.encryptionSecret ??
      process.env.STORAGE_ENCRYPTION_SECRET ??
      ''
    ).trim();

    if (!this.githubClientId || !this.githubClientSecret) {
      throw new Error('缺少 GitHub OAuth 配置（GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET）。');
    }
    if (!jwtKey) {
      throw new Error('缺少 JWT 签名密钥（JWT_SIGNING_KEY）。');
    }
    if (!this.encryptionSecret) {
      throw new Error('缺少持久化加密密钥（STORAGE_ENCRYPTION_SECRET）。');
    }

    this.jwtSecretBytes = new TextEncoder().encode(jwtKey);
    this.allowedGitHubId = (
      options.allowedGitHubId ??
      process.env.ALLOWED_GITHUB_ID ??
      DEFAULT_ALLOWED_GITHUB_ID
    ).trim();
    this.allowedGitHubLogin = (
      options.allowedGitHubLogin ??
      process.env.ALLOWED_GITHUB_LOGIN ??
      DEFAULT_ALLOWED_GITHUB_LOGIN
    ).trim();

    if (!this.allowedGitHubId || !this.allowedGitHubLogin) {
      throw new Error('GitHub 白名单配置（ALLOWED_GITHUB_ID / ALLOWED_GITHUB_LOGIN）不能为空。');
    }

    this.githubOAuthBaseUrl = normalizeBaseUrl(
      options.githubOAuthBaseUrl ?? process.env.GITHUB_OAUTH_BASE_URL ?? 'https://github.com',
    );
    this.githubApiBaseUrl = normalizeBaseUrl(
      options.githubApiBaseUrl ?? process.env.GITHUB_API_BASE_URL ?? 'https://api.github.com',
    );
    this.explicitDataDir = options.dataDir ? path.resolve(options.dataDir) : undefined;

    this.maxClients = options.maxClients ?? DEFAULT_MAX_CLIENTS;
    this.maxPendingAuthorizations =
      options.maxPendingAuthorizations ?? DEFAULT_MAX_PENDING_AUTHORIZATIONS;
    this.pendingAuthTtlSeconds = options.pendingAuthTtlSeconds ?? DEFAULT_PENDING_AUTH_TTL_SECONDS;
    this.maxAuthCodes = options.maxAuthCodes ?? DEFAULT_MAX_AUTH_CODES;
    this.authCodeTtlSeconds = options.authCodeTtlSeconds ?? DEFAULT_AUTH_CODE_TTL_SECONDS;
    this.accessTokenTtlSeconds = options.accessTokenTtlSeconds ?? DEFAULT_ACCESS_TOKEN_TTL_SECONDS;
    this.refreshTokenTtlSeconds =
      options.refreshTokenTtlSeconds ?? DEFAULT_REFRESH_TOKEN_TTL_SECONDS;
    this.refreshTokenGraceSeconds = Math.max(
      0,
      options.refreshTokenGraceSeconds ?? DEFAULT_REFRESH_TOKEN_GRACE_SECONDS,
    );
    this.maxRefreshTokens = options.maxRefreshTokens ?? DEFAULT_MAX_REFRESH_TOKENS;
    this.now = options.now ?? (() => Date.now());

    this.clientsStore = {
      getClient: (clientId: string) => this.getRegisteredClient(clientId),
      registerClient: client => this.registerNewClient(client),
    };
  }

  private resolveOAuthDir(): string {
    return path.join(this.explicitDataDir ?? getDataDir(), 'oauth');
  }

  private clientsFilePath(oauthDir = this.resolveOAuthDir()): string {
    return path.join(oauthDir, 'clients.json');
  }

  private tokensFilePath(oauthDir = this.resolveOAuthDir()): string {
    return path.join(oauthDir, 'tokens.json');
  }

  private async withStoreLock<T>(fn: (oauthDir: string) => Promise<T>): Promise<T> {
    const oauthDir = this.resolveOAuthDir();
    return withSerial(`oauth-store:${oauthDir}`, async () => {
      await this.ensureLoadedUnlocked(oauthDir);
      return fn(oauthDir);
    });
  }

  private async ensureLoadedUnlocked(oauthDir: string): Promise<void> {
    if (this.loadedDir === oauthDir) {
      return;
    }

    this.clients.clear();
    this.refreshTokens.clear();

    const clientsFile = this.clientsFilePath(oauthDir);
    const rawClients = await readJson<unknown>(clientsFile, undefined);
    if (rawClients !== undefined) {
      if (!isEncryptedEnvelope(rawClients)) {
        throw new Error('OAuth 客户端持久化文件未加密或格式无效。');
      }
      const payload = decryptSessionPayload<PersistedClientsPayload>(
        rawClients,
        this.encryptionSecret,
      );
      if (payload?.v === 1 && Array.isArray(payload.clients)) {
        for (const item of payload.clients) {
          if (item?.client?.client_id) {
            this.clients.set(item.client.client_id, {
              client: item.client,
              registeredAt:
                typeof item.registeredAt === 'number' && Number.isFinite(item.registeredAt)
                  ? item.registeredAt
                  : 0,
            });
          }
        }
      }
    }

    const tokensFile = this.tokensFilePath(oauthDir);
    const rawTokens = await readJson<unknown>(tokensFile, undefined);
    if (rawTokens !== undefined) {
      if (!isEncryptedEnvelope(rawTokens)) {
        throw new Error('OAuth 令牌持久化文件未加密或格式无效。');
      }
      const payload = decryptSessionPayload<PersistedTokensPayload>(
        rawTokens,
        this.encryptionSecret,
      );
      const nowSec = Math.floor(this.now() / 1000);
      if (payload?.v === 1 && Array.isArray(payload.refreshTokens)) {
        for (const record of payload.refreshTokens) {
          if (
            record &&
            typeof record.tokenHash === 'string' &&
            typeof record.clientId === 'string' &&
            typeof record.expiresAt === 'number' &&
            record.expiresAt > nowSec
          ) {
            this.refreshTokens.set(record.tokenHash, record);
          }
        }
      }
    }

    this.loadedDir = oauthDir;
  }

  private async persistClientsUnlocked(oauthDir: string): Promise<void> {
    await fs.mkdir(oauthDir, { recursive: true, mode: 0o700 });
    const payload: PersistedClientsPayload = {
      v: 1,
      clients: [...this.clients.values()],
    };
    const envelope = encryptSessionPayload(payload, this.encryptionSecret);
    await writeJson(this.clientsFilePath(oauthDir), envelope);
  }

  private async persistTokensUnlocked(oauthDir: string): Promise<void> {
    await fs.mkdir(oauthDir, { recursive: true, mode: 0o700 });
    const payload: PersistedTokensPayload = {
      v: 1,
      refreshTokens: [...this.refreshTokens.values()],
    };
    const envelope = encryptSessionPayload(payload, this.encryptionSecret);
    await writeJson(this.tokensFilePath(oauthDir), envelope);
  }

  private pruneExpiredInMemory(nowMs = this.now()): void {
    const nowSec = Math.floor(nowMs / 1000);

    for (const [state, pending] of this.pendingAuthorizations) {
      if (pending.expiresAt <= nowMs) {
        this.pendingAuthorizations.delete(state);
      }
    }

    for (const [code, record] of this.authCodes) {
      if (record.expiresAt <= nowMs) {
        this.authCodes.delete(code);
      }
    }

    for (const [jti, exp] of this.revokedAccessJtis) {
      if (exp <= nowSec) {
        this.revokedAccessJtis.delete(jti);
      }
    }

    for (const [oldHash, entry] of this.rotatedRefreshGrace) {
      if (entry.expiresAtMs <= nowMs) {
        this.rotatedRefreshGrace.delete(oldHash);
      }
    }
  }

  private pruneExpiredRefreshTokensUnlocked(nowSec = Math.floor(this.now() / 1000)): boolean {
    let changed = false;
    for (const [tokenHash, record] of this.refreshTokens) {
      if (record.expiresAt <= nowSec) {
        this.refreshTokens.delete(tokenHash);
        changed = true;
      }
    }
    return changed;
  }

  private activeClientIdsUnlocked(nowMs = this.now()): Set<string> {
    this.pruneExpiredInMemory(nowMs);
    this.pruneExpiredRefreshTokensUnlocked(Math.floor(nowMs / 1000));

    const active = new Set<string>();
    for (const record of this.refreshTokens.values()) {
      active.add(record.clientId);
    }
    for (const record of this.authCodes.values()) {
      active.add(record.clientId);
    }
    for (const pending of this.pendingAuthorizations.values()) {
      active.add(pending.clientId);
    }
    return active;
  }

  private resolveTargetResource(resource?: URL): string {
    if (!resource) {
      return this.mcpResourceUrl.href;
    }
    if (comparableResourceUrl(resource) !== comparableResourceUrl(this.mcpResourceUrl)) {
      throw new InvalidTargetError('请求的 resource 不属于当前 MCP 服务端点。');
    }
    return this.mcpResourceUrl.href;
  }

  private async getRegisteredClient(
    clientId: string,
  ): Promise<OAuthClientInformationFull | undefined> {
    return this.withStoreLock(async () => {
      const record = this.clients.get(clientId);
      return record ? { ...record.client } : undefined;
    });
  }

  private async registerNewClient(
    input: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'> &
      Partial<Pick<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>>,
  ): Promise<OAuthClientInformationFull> {
    if (!Array.isArray(input.redirect_uris) || input.redirect_uris.length === 0) {
      throw new InvalidClientMetadataError('redirect_uris 至少需要包含一个回调地址。');
    }

    const validatedRedirects = input.redirect_uris.map(uri => validateOAuthRedirectUri(uri));
    const authMethod = input.token_endpoint_auth_method;
    if (
      authMethod !== undefined &&
      !['none', 'client_secret_post', 'client_secret_basic'].includes(authMethod)
    ) {
      throw new InvalidClientMetadataError(
        `不支持的 token_endpoint_auth_method：${authMethod}`,
      );
    }

    const nowMs = this.now();
    const nowSec = Math.floor(nowMs / 1000);
    const isPublic = authMethod === 'none';
    const clientId = input.client_id || crypto.randomUUID();
    const issuedAt = input.client_id_issued_at ?? nowSec;
    const clientSecret = isPublic
      ? undefined
      : input.client_secret || crypto.randomBytes(32).toString('hex');

    const fullClient: OAuthClientInformationFull = {
      ...input,
      redirect_uris: validatedRedirects,
      token_endpoint_auth_method: isPublic ? 'none' : 'client_secret_post',
      client_id: clientId,
      client_id_issued_at: issuedAt,
      client_secret: clientSecret,
      // Explicitly never expire DCR secrets (0 = non-expiring per RFC 7591)
      client_secret_expires_at: isPublic ? undefined : 0,
    };

    return this.withStoreLock(async oauthDir => {
      if (!this.clients.has(clientId) && this.clients.size >= this.maxClients) {
        const activeIds = this.activeClientIdsUnlocked(nowMs);
        let victimId: string | undefined;
        let victimTime = Number.POSITIVE_INFINITY;

        for (const [id, entry] of this.clients) {
          if (!activeIds.has(id) && entry.registeredAt < victimTime) {
            victimId = id;
            victimTime = entry.registeredAt;
          }
        }

        if (!victimId) {
          throw new TooManyRequestsError('已达到活跃注册客户端容量上限，请先撤销旧客户端令牌。');
        }
        this.clients.delete(victimId);
      }

      this.clients.set(clientId, {
        client: fullClient,
        registeredAt: nowMs,
      });
      await this.persistClientsUnlocked(oauthDir);
      return { ...fullClient };
    });
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: HttpResponseLike,
  ): Promise<void> {
    const nowMs = this.now();
    this.pruneExpiredInMemory(nowMs);

    validateOAuthRedirectUri(params.redirectUri);
    const targetResource = this.resolveTargetResource(params.resource);

    while (this.pendingAuthorizations.size >= this.maxPendingAuthorizations) {
      const oldestKey = this.pendingAuthorizations.keys().next().value;
      if (!oldestKey) {
        break;
      }
      this.pendingAuthorizations.delete(oldestKey);
    }

    const upstreamState = crypto.randomBytes(32).toString('base64url');
    const scopes =
      params.scopes && params.scopes.filter(Boolean).length > 0
        ? params.scopes.filter(Boolean)
        : ['read:user'];

    this.pendingAuthorizations.set(upstreamState, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      clientState: params.state,
      codeChallenge: params.codeChallenge,
      scopes,
      resource: targetResource,
      createdAt: nowMs,
      expiresAt: nowMs + this.pendingAuthTtlSeconds * 1000,
    });

    const githubAuthorizeUrl = new URL('/login/oauth/authorize', this.githubOAuthBaseUrl);
    githubAuthorizeUrl.searchParams.set('client_id', this.githubClientId);
    githubAuthorizeUrl.searchParams.set('redirect_uri', this.callbackUrl.href);
    githubAuthorizeUrl.searchParams.set('scope', 'read:user');
    githubAuthorizeUrl.searchParams.set('state', upstreamState);

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.redirect(302, githubAuthorizeUrl.href);
  }

  async handleGitHubCallback(req: HttpRequestLike, res: HttpResponseLike): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');

    const nowMs = this.now();
    this.pruneExpiredInMemory(nowMs);

    const upstreamState = queryStringParam(req.query, 'state');
    if (!upstreamState) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'Missing OAuth state parameter.',
      });
      return;
    }

    const pending = this.pendingAuthorizations.get(upstreamState);
    this.pendingAuthorizations.delete(upstreamState);

    if (!pending || pending.expiresAt <= nowMs) {
      res.status(400).json({
        error: 'invalid_request',
        error_description: 'Invalid or expired OAuth authorization state.',
      });
      return;
    }

    const upstreamError = queryStringParam(req.query, 'error');
    const upstreamCode = queryStringParam(req.query, 'code');
    if (upstreamError || !upstreamCode) {
      res.status(403).json({
        error: 'access_denied',
        error_description: 'Upstream GitHub authorization was denied or incomplete.',
      });
      return;
    }

    const registeredClient = await this.getRegisteredClient(pending.clientId);
    if (!registeredClient) {
      res.status(400).json({
        error: 'invalid_client',
        error_description: 'Registered OAuth client no longer exists.',
      });
      return;
    }

    let githubAccessToken = '';
    let githubUser: { id?: unknown; login?: unknown } | undefined;
    try {
      const tokenUrl = new URL('/login/oauth/access_token', this.githubOAuthBaseUrl);
      const tokenForm = new URLSearchParams({
        client_id: this.githubClientId,
        client_secret: this.githubClientSecret,
        code: upstreamCode,
        redirect_uri: this.callbackUrl.href,
      });

      const tokenResponse = await fetch(tokenUrl.href, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': 'cuhksz-blackboard-mcp/0.2.1',
        },
        body: tokenForm.toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });

      if (!tokenResponse.ok) {
        res.status(502).json({
          error: 'temporarily_unavailable',
          error_description: 'Failed to exchange authorization code with GitHub.',
        });
        return;
      }

      const tokenData = (await tokenResponse.json()) as Record<string, unknown>;
      if (typeof tokenData.access_token !== 'string' || !tokenData.access_token.trim()) {
        res.status(403).json({
          error: 'access_denied',
          error_description: 'GitHub did not return an access token.',
        });
        return;
      }
      githubAccessToken = tokenData.access_token.trim();

      const userUrl = new URL('/user', this.githubApiBaseUrl);
      const userResponse = await fetch(userUrl.href, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${githubAccessToken}`,
          accept: 'application/vnd.github+json',
          'user-agent': 'cuhksz-blackboard-mcp/0.2.1',
          'x-github-api-version': '2022-11-28',
        },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });

      if (!userResponse.ok) {
        res.status(502).json({
          error: 'temporarily_unavailable',
          error_description: 'Failed to verify GitHub user profile.',
        });
        return;
      }

      githubUser = (await userResponse.json()) as { id?: unknown; login?: unknown };
    } catch {
      res.status(502).json({
        error: 'temporarily_unavailable',
        error_description: 'Upstream GitHub authentication request failed.',
      });
      return;
    } finally {
      // Ephemeral upstream token is strictly single-use in memory; never persisted or logged.
      githubAccessToken = '';
    }

    const actualId =
      githubUser?.id !== undefined && githubUser?.id !== null
        ? String(githubUser.id).trim()
        : '';
    const actualLogin =
      typeof githubUser?.login === 'string' ? githubUser.login.trim() : '';

    const idMatches =
      Boolean(actualId) && constantTimeStringEqual(actualId, this.allowedGitHubId);
    const loginMatches =
      Boolean(actualLogin) &&
      constantTimeStringEqual(actualLogin.toLowerCase(), this.allowedGitHubLogin.toLowerCase());

    if (!idMatches || !loginMatches) {
      res.status(403).json({
        error: 'access_denied',
        error_description: 'GitHub account is not authorized for this MCP server.',
      });
      return;
    }

    while (this.authCodes.size >= this.maxAuthCodes) {
      const oldestCode = this.authCodes.keys().next().value;
      if (!oldestCode) {
        break;
      }
      this.authCodes.delete(oldestCode);
    }

    const mcpCode = crypto.randomBytes(32).toString('base64url');
    this.authCodes.set(mcpCode, {
      code: mcpCode,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      scopes: pending.scopes,
      resource: pending.resource,
      githubId: actualId,
      githubLogin: actualLogin,
      createdAt: nowMs,
      expiresAt: nowMs + this.authCodeTtlSeconds * 1000,
      challenged: false,
    });

    const redirectTarget = new URL(pending.redirectUri);
    redirectTarget.searchParams.set('code', mcpCode);
    if (pending.clientState !== undefined) {
      redirectTarget.searchParams.set('state', pending.clientState);
    }

    res.redirect(302, redirectTarget.href);
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    const nowMs = this.now();
    this.pruneExpiredInMemory(nowMs);

    const record = this.authCodes.get(authorizationCode);
    if (!record) {
      throw new InvalidGrantError('Invalid or expired authorization code.');
    }

    if (record.clientId !== client.client_id || record.challenged || record.expiresAt <= nowMs) {
      this.authCodes.delete(authorizationCode);
      throw new InvalidGrantError('Invalid or already consumed authorization code.');
    }

    record.challenged = true;
    return record.codeChallenge;
  }

  private async signAccessToken(params: {
    clientId: string;
    scopes: string[];
    audience: string;
    githubId: string;
    githubLogin: string;
    nowSec: number;
    jti?: string;
  }): Promise<string> {
    const jti = params.jti ?? crypto.randomUUID();
    return new SignJWT({
      client_id: params.clientId,
      scope: params.scopes.join(' '),
      github_id: params.githubId,
      github_login: params.githubLogin,
    })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(this.issuerUrl.href)
      .setSubject(params.githubId)
      .setAudience(params.audience)
      .setIssuedAt(params.nowSec)
      .setExpirationTime(params.nowSec + this.accessTokenTtlSeconds)
      .setJti(jti)
      .sign(this.jwtSecretBytes);
  }

  private async issueTokensUnlocked(
    oauthDir: string,
    params: {
      clientId: string;
      scopes: string[];
      audience: string;
      githubId: string;
      githubLogin: string;
      nowMs: number;
      replacedRefreshTokenHash?: string;
    },
  ): Promise<{ tokens: OAuthTokens; refreshTokenHash: string; jti: string; exp: number }> {
    const nowSec = Math.floor(params.nowMs / 1000);
    const jti = crypto.randomUUID();
    const exp = nowSec + this.accessTokenTtlSeconds;
    const accessToken = await this.signAccessToken({
      clientId: params.clientId,
      scopes: params.scopes,
      audience: params.audience,
      githubId: params.githubId,
      githubLogin: params.githubLogin,
      nowSec,
      jti,
    });

    const rawRefreshToken = crypto.randomBytes(48).toString('base64url');
    const refreshTokenHash = hash(rawRefreshToken);

    this.pruneExpiredRefreshTokensUnlocked(nowSec);
    if (params.replacedRefreshTokenHash) {
      this.refreshTokens.delete(params.replacedRefreshTokenHash);
    }

    if (this.refreshTokens.size >= this.maxRefreshTokens) {
      let oldestHash: string | undefined;
      let oldestIssued = Number.POSITIVE_INFINITY;
      for (const [keyHash, rec] of this.refreshTokens) {
        if (rec.issuedAt < oldestIssued) {
          oldestHash = keyHash;
          oldestIssued = rec.issuedAt;
        }
      }
      if (oldestHash) {
        this.refreshTokens.delete(oldestHash);
      }
    }

    this.refreshTokens.set(refreshTokenHash, {
      tokenHash: refreshTokenHash,
      clientId: params.clientId,
      scopes: params.scopes,
      resource: params.audience,
      githubId: params.githubId,
      githubLogin: params.githubLogin,
      issuedAt: nowSec,
      expiresAt: nowSec + this.refreshTokenTtlSeconds,
    });
    await this.persistTokensUnlocked(oauthDir);

    const tokens: OAuthTokens = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.accessTokenTtlSeconds,
      refresh_token: rawRefreshToken,
      scope: params.scopes.join(' '),
    };

    return { tokens, refreshTokenHash, jti, exp };
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const nowMs = this.now();
    this.pruneExpiredInMemory(nowMs);

    const record = this.authCodes.get(authorizationCode);
    // Single-use enforcement: delete unconditionally on first exchange attempt
    this.authCodes.delete(authorizationCode);

    if (!record || record.expiresAt <= nowMs || record.clientId !== client.client_id) {
      throw new InvalidGrantError('Invalid or expired authorization code.');
    }

    if (client.redirect_uris.length > 1 && redirectUri === undefined) {
      throw new InvalidGrantError(
        'redirect_uri is required when client has multiple registered redirect_uris.',
      );
    }

    if (redirectUri !== undefined && redirectUri !== record.redirectUri) {
      throw new InvalidGrantError('redirect_uri does not match the authorization request.');
    }

    if (codeVerifier !== undefined) {
      const computedChallenge = crypto
        .createHash('sha256')
        .update(codeVerifier, 'ascii')
        .digest('base64url');
      if (!constantTimeStringEqual(computedChallenge, record.codeChallenge)) {
        throw new InvalidGrantError('code_verifier does not match the challenge.');
      }
    }

    const audience = resource ? this.resolveTargetResource(resource) : record.resource;

    return this.withStoreLock(async oauthDir => {
      const issued = await this.issueTokensUnlocked(oauthDir, {
        clientId: client.client_id,
        scopes: record.scopes,
        audience,
        githubId: record.githubId,
        githubLogin: record.githubLogin,
        nowMs: this.now(),
      });
      return issued.tokens;
    });
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    if (!refreshToken || typeof refreshToken !== 'string') {
      throw new InvalidGrantError('Missing refresh token.');
    }

    const tokenHash = hash(refreshToken);
    const requestedScopes =
      scopes && scopes.filter(Boolean).length > 0 ? scopes.filter(Boolean) : undefined;

    return this.withStoreLock(async oauthDir => {
      const nowMs = this.now();
      const nowSec = Math.floor(nowMs / 1000);
      this.pruneExpiredInMemory(nowMs);
      const pruned = this.pruneExpiredRefreshTokensUnlocked(nowSec);

      const found = this.refreshTokens.get(tokenHash);
      if (!found) {
        const grace = this.rotatedRefreshGrace.get(tokenHash);
        if (
          grace &&
          grace.expiresAtMs > nowMs &&
          grace.clientId === client.client_id &&
          this.refreshTokens.has(grace.newTokenHash)
        ) {
          if (requestedScopes) {
            const sameScopeSet =
              requestedScopes.length === grace.scopes.length &&
              requestedScopes.every(s => grace.scopes.includes(s));
            if (!sameScopeSet) {
              throw new InvalidGrantError(
                'Concurrent refresh scope does not match rotated token.',
              );
            }
          }
          const expectedAud = resource ? this.resolveTargetResource(resource) : grace.audience;
          if (expectedAud !== grace.audience) {
            throw new InvalidGrantError(
              'Concurrent refresh resource does not match rotated token.',
            );
          }
          if (pruned) {
            await this.persistTokensUnlocked(oauthDir);
          }
          return { ...grace.tokens };
        }

        if (grace) {
          this.rotatedRefreshGrace.delete(tokenHash);
        }
        if (pruned) {
          await this.persistTokensUnlocked(oauthDir);
        }
        throw new InvalidGrantError('Invalid or expired refresh token.');
      }

      if (found.expiresAt <= nowSec) {
        this.refreshTokens.delete(tokenHash);
        await this.persistTokensUnlocked(oauthDir);
        throw new InvalidGrantError('Invalid or expired refresh token.');
      }

      if (found.clientId !== client.client_id) {
        if (pruned) {
          await this.persistTokensUnlocked(oauthDir);
        }
        throw new InvalidGrantError('Invalid or expired refresh token.');
      }

      const effectiveScopes = requestedScopes ?? [...found.scopes];
      for (const requestedScope of effectiveScopes) {
        if (!found.scopes.includes(requestedScope)) {
          throw new InvalidGrantError(`Requested scope '${requestedScope}' exceeds granted scopes.`);
        }
      }

      const audience = resource
        ? this.resolveTargetResource(resource)
        : found.resource || this.mcpResourceUrl.href;

      // Client presenting `tokenHash` proves receipt of `tokenHash`; retire any prior grace pointer to it.
      for (const [prevOldHash, graceEntry] of this.rotatedRefreshGrace) {
        if (graceEntry.newTokenHash === tokenHash) {
          this.rotatedRefreshGrace.delete(prevOldHash);
        }
      }

      const issued = await this.issueTokensUnlocked(oauthDir, {
        clientId: client.client_id,
        scopes: effectiveScopes,
        audience,
        githubId: found.githubId,
        githubLogin: found.githubLogin,
        nowMs,
        replacedRefreshTokenHash: tokenHash,
      });

      if (this.refreshTokenGraceSeconds > 0) {
        while (this.rotatedRefreshGrace.size >= DEFAULT_MAX_REFRESH_GRACE_ENTRIES) {
          const oldestGraceKey = this.rotatedRefreshGrace.keys().next().value;
          if (!oldestGraceKey) {
            break;
          }
          this.rotatedRefreshGrace.delete(oldestGraceKey);
        }
        this.rotatedRefreshGrace.set(tokenHash, {
          oldTokenHash: tokenHash,
          newTokenHash: issued.refreshTokenHash,
          clientId: client.client_id,
          scopes: effectiveScopes,
          audience,
          accessTokenJti: issued.jti,
          accessTokenExp: issued.exp,
          tokens: { ...issued.tokens },
          expiresAtMs: nowMs + this.refreshTokenGraceSeconds * 1000,
        });
      }

      return issued.tokens;
    });
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (!token || typeof token !== 'string') {
      throw new InvalidTokenError('Missing access token.');
    }

    const nowMs = this.now();
    this.pruneExpiredInMemory(nowMs);

    let payload: Record<string, unknown>;
    try {
      const verified = await jwtVerify(token, this.jwtSecretBytes, {
        algorithms: ['HS256'],
        issuer: this.issuerUrl.href,
        currentDate: new Date(nowMs),
      });
      payload = verified.payload as Record<string, unknown>;
    } catch {
      throw new InvalidTokenError('Invalid or expired access token.');
    }

    const jti = typeof payload.jti === 'string' ? payload.jti : undefined;
    if (jti && this.revokedAccessJtis.has(jti)) {
      throw new InvalidTokenError('Access token has been revoked.');
    }

    const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
    const githubLogin =
      typeof payload.github_login === 'string' ? payload.github_login.trim() : '';
    if (
      !sub ||
      !githubLogin ||
      !constantTimeStringEqual(sub, this.allowedGitHubId) ||
      !constantTimeStringEqual(githubLogin.toLowerCase(), this.allowedGitHubLogin.toLowerCase())
    ) {
      throw new InvalidTokenError('Token subject is not authorized.');
    }

    const clientId = typeof payload.client_id === 'string' ? payload.client_id : '';
    if (!clientId) {
      throw new InvalidTokenError('Token missing client_id claim.');
    }

    const rawAud = Array.isArray(payload.aud) ? payload.aud[0] : payload.aud;
    if (typeof rawAud !== 'string' || !rawAud) {
      throw new InvalidTokenError('Token missing aud claim.');
    }

    let resourceUrl: URL;
    try {
      resourceUrl = new URL(rawAud);
    } catch {
      throw new InvalidTokenError('Token aud claim is not a valid URL.');
    }

    const expiresAt = typeof payload.exp === 'number' ? payload.exp : undefined;
    if (expiresAt === undefined || !Number.isFinite(expiresAt)) {
      throw new InvalidTokenError('Token missing exp claim.');
    }

    const scopeStr = typeof payload.scope === 'string' ? payload.scope.trim() : '';
    const scopes = scopeStr ? scopeStr.split(/\s+/).filter(Boolean) : [];

    return {
      token,
      clientId,
      scopes,
      expiresAt,
      resource: resourceUrl,
      extra: {
        githubId: sub,
        githubLogin,
      },
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    if (!request.token) {
      return;
    }

    const tokenHash = hash(request.token);
    await this.withStoreLock(async oauthDir => {
      let dirty = false;
      const existing = this.refreshTokens.get(tokenHash);
      if (existing && existing.clientId === client.client_id) {
        this.refreshTokens.delete(tokenHash);
        dirty = true;
      }

      for (const [oldHash, grace] of this.rotatedRefreshGrace) {
        if (
          grace.clientId === client.client_id &&
          (grace.oldTokenHash === tokenHash || grace.newTokenHash === tokenHash)
        ) {
          this.rotatedRefreshGrace.delete(oldHash);
          if (this.refreshTokens.delete(grace.newTokenHash)) {
            dirty = true;
          }
          this.revokedAccessJtis.set(grace.accessTokenJti, grace.accessTokenExp);
        }
      }

      if (dirty) {
        await this.persistTokensUnlocked(oauthDir);
      }
    });

    try {
      const verified = await jwtVerify(request.token, this.jwtSecretBytes, {
        algorithms: ['HS256'],
        issuer: this.issuerUrl.href,
        currentDate: new Date(this.now()),
      });
      const p = verified.payload as Record<string, unknown>;
      if (
        p.client_id === client.client_id &&
        typeof p.jti === 'string' &&
        typeof p.exp === 'number'
      ) {
        this.revokedAccessJtis.set(p.jti, p.exp);
        for (const [oldHash, grace] of this.rotatedRefreshGrace) {
          if (grace.clientId === client.client_id && grace.accessTokenJti === p.jti) {
            this.rotatedRefreshGrace.delete(oldHash);
          }
        }
      }
    } catch {
      // Per RFC 7009 §2.2, invalid or expired tokens do not cause an error on revocation.
    }
  }
}
