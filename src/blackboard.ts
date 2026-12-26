import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, getDataDir, key, readJson, readSessionState, writeJson } from './store.js';
import { withSerial } from './concurrency.js';
import { parseContent, parseCourses, parseRoots, isAnnouncement } from './parse.js';
import {
  LoginRequired,
  type Catalog,
  type Course,
  type ProbedFileMetadata,
  type Resource,
} from './types.js';
import { isCourseAnnouncementUrl } from './announcement-parser.js';
import { isAssignmentView } from './native.js';
import { errorMessage } from './errors.js';
import { CookieJarHttpClient } from './http.js';
import {
  getStateFile,
  isAuthenticatedPage,
  looksLikeLogin,
  recoverSession,
  saveSession,
  stateFile,
  type SessionState,
} from './session.js';

export { stateFile, looksLikeLogin };

export const PORTAL_COURSES_PATH =
  '/webapps/portal/execute/tabs/tabAction?tab_tab_group_id=_2_1';
export const PORTAL_AJAX_COURSES_PATH =
  '/webapps/portal/execute/tabs/tabAction?action=refreshAjaxModule&modId=_22_1&tabId=_2_1&tab_tab_group_id=_2_1';

export function getCourseFile(): string {
  const current = path.join(getDataDir(), 'courses.json');
  if (courseFile !== current) {
    courseFile = current;
  }
  return current;
}

export let courseFile: string = path.join(getDataDir(), 'courses.json');

export const catalogFile = (id: string): string =>
  path.join(getDataDir(), 'catalogs', `${key(id)}.json`);

export function extractAjaxModuleHtml(payload: string): string {
  const matches = [...payload.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/gi)];
  if (matches.length > 0) {
    return matches.map(match => match[1]).join('\n');
  }
  return payload;
}

export class Blackboard {
  private readonly instanceId = crypto.randomUUID();
  private valid = false;
  private readonly invalid = new WeakSet<CookieJarHttpClient>();
  private refreshing?: Promise<void>;
  private readonly retired: CookieJarHttpClient[] = [];

  private constructor(
    public http: CookieJarHttpClient,
    public baseUrl: string,
    private baseline: SessionState,
  ) {}

  static async open(): Promise<Blackboard> {
    const currentStateFile = getStateFile();
    await fs.access(currentStateFile).catch(() => {
      throw new LoginRequired();
    });
    const cfg = await config();
    const baseline = await readSessionState<SessionState>(
      { cookies: [], origins: [] },
      currentStateFile,
    );
    const client = new CookieJarHttpClient({
      storageState: baseline,
      timeoutMs: 60_000,
    });
    return new Blackboard(client, cfg.baseUrl, baseline);
  }

  markValid(): void {
    if (!this.invalid.has(this.http)) {
      this.valid = true;
    }
  }

  async flushSession(): Promise<void> {
    await withSerial(`bb-flush:${this.instanceId}`, async () => {
      if (!this.valid || this.invalid.has(this.http) || !this.http.isDirty()) {
        return;
      }
      const snapshot = await this.http.storageState();
      const saved = await saveSession(this.baseline, snapshot, this.baseUrl);
      this.baseline = saved;
      this.http.markClean();
    });
  }

  async close(): Promise<void> {
    try {
      await withSerial(`bb-flush:${this.instanceId}`, async () => {
        if (this.valid && !this.invalid.has(this.http)) {
          const saved = await saveSession(
            this.baseline,
            await this.http.storageState(),
            this.baseUrl,
          );
          this.baseline = saved;
          this.http.markClean();
        }
      });
    } finally {
      await Promise.all([this.http, ...this.retired].map(http => http.dispose()));
    }
  }

  async withSession<T>(action: () => Promise<T>): Promise<T> {
    const original = this.http;
    try {
      return await action();
    } catch (error) {
      if (!(error instanceof LoginRequired)) {
        throw error;
      }
      this.invalid.add(original);
      if (this.http === original) {
        this.valid = false;
        if (!this.refreshing) {
          this.refreshing = this.refreshSession().finally(() => {
            this.refreshing = undefined;
          });
        }
        await this.refreshing;
      }
      try {
        return await action();
      } catch (retryError) {
        if (retryError instanceof LoginRequired) {
          this.valid = false;
          this.invalid.add(this.http);
        }
        throw retryError;
      }
    }
  }

  private async refreshSession(): Promise<void> {
    const result = await recoverSession(this.baseline);
    if (!result.authenticated) {
      if (result.connection === 'unavailable') {
        throw new Error(result.message);
      }
      throw new LoginRequired();
    }
    const baseline = await readSessionState<SessionState>(
      { cookies: [], origins: [] },
      getStateFile(),
    );
    const http = new CookieJarHttpClient({
      storageState: baseline,
      timeoutMs: 60_000,
    });
    this.retired.push(this.http);
    this.http = http;
    this.baseline = baseline;
    this.valid = true;
  }

  async html(url: string): Promise<string> {
    if (new URL(url).origin !== new URL(this.baseUrl).origin || isAnnouncement(url)) {
      throw new Error('仅扫描当前 Blackboard 的课程 Content');
    }
    return this.withSession(() => this.readHtml(url)).catch(error => {
      if (error instanceof LoginRequired) {
        throw error;
      }
      throw new Error(errorMessage(error));
    });
  }

  async announcementHtml(url: string, courseId: string): Promise<string> {
    if (!isCourseAnnouncementUrl(url, this.baseUrl, courseId)) {
      throw new Error('只允许读取指定课程的公告列表。');
    }
    return this.withSession(() => this.readHtml(url, courseId)).catch(error => {
      if (error instanceof LoginRequired) {
        throw error;
      }
      throw new Error(errorMessage(error));
    });
  }

  async assignmentHtml(url: string, courseId: string, contentId: string): Promise<string> {
    return this.withSession(() => this.readAssignmentHtml(url, courseId, contentId));
  }

  async probeFile(url: string): Promise<ProbedFileMetadata> {
    return this.withSession(() =>
      this.http.probeFileUrl(url, {
        baseUrl: this.baseUrl,
      }),
    );
  }

  private async readAssignmentHtml(
    url: string,
    courseId: string,
    contentId: string,
  ): Promise<string> {
    // Validate every redirect before sending the next request; never follow an action URL.
    let current = url;
    for (let redirects = 0; redirects < 5; redirects++) {
      if (!isAssignmentView(current, this.baseUrl, courseId, contentId)) {
        throw new Error('只允许读取指定作业的查看页面。');
      }
      const response = await this.http.get(current, { maxRedirects: 0, timeout: 20_000 });
      try {
        if (response.status() >= 300 && response.status() < 400) {
          const location = response.headers().location;
          if (!location) {
            throw new Error('作业页面跳转缺少目标。');
          }
          const next = new URL(location, current).href;
          if (looksLikeLogin('', next, this.baseUrl)) {
            throw new LoginRequired();
          }
          if (!isAssignmentView(next, this.baseUrl, courseId, contentId)) {
            throw new Error('作业页面跳转到未支持的地址，已停止。');
          }
          current = next;
          continue;
        }
        const text = await response.text();
        if (response.status() === 401 || looksLikeLogin(text, response.url(), this.baseUrl)) {
          throw new LoginRequired();
        }
        if (!response.ok()) {
          throw new Error(`读取作业失败（HTTP ${response.status()}）`);
        }
        if (isAuthenticatedPage(text, response.url(), this.baseUrl)) {
          this.valid = true;
        }
        return text;
      } finally {
        await response.dispose();
      }
    }
    throw new Error('作业页面跳转次数超过上限。');
  }

  private async readHtml(url: string, announcementCourse?: string): Promise<string> {
    const response = await this.http.get(url, announcementCourse ? { timeout: 20_000 } : {});
    try {
      const text = await response.text();
      if (looksLikeLogin(text, response.url(), this.baseUrl) || response.status() === 401) {
        throw new LoginRequired();
      }
      if (!response.ok()) {
        throw new Error(`读取资源失败（HTTP ${response.status()}）`);
      }
      if (isAuthenticatedPage(text, response.url(), this.baseUrl)) {
        this.valid = true;
      }
      if (
        announcementCourse &&
        !isCourseAnnouncementUrl(response.url(), this.baseUrl, announcementCourse)
      ) {
        throw new Error('公告页面跳转到了其他页面，未继续解析。');
      }
      return text;
    } finally {
      await response.dispose();
    }
  }

  async courses(): Promise<Course[]> {
    const portalUrl = new URL(PORTAL_COURSES_PATH, this.baseUrl).href;
    const portalHtml = await this.html(portalUrl);
    let courses = parseCourses(portalHtml, this.baseUrl);

    if (!courses.length) {
      // Original Learn can defer module rendering to its native AJAX module refresh XML endpoint.
      const ajaxUrl = new URL(PORTAL_AJAX_COURSES_PATH, this.baseUrl).href;
      const ajaxResponse = await this.html(ajaxUrl);
      const moduleHtml = extractAjaxModuleHtml(ajaxResponse);
      courses = parseCourses(moduleHtml, this.baseUrl);
      if (
        !courses.length &&
        !isAuthenticatedPage(portalHtml, portalUrl, this.baseUrl) &&
        !/action=logout/.test(moduleHtml)
      ) {
        throw new LoginRequired();
      }
    }

    if (!courses.length) {
      throw new Error('未找到可访问课程：可能没有课程，或 Blackboard 页面结构已变化。');
    }

    await writeJson(getCourseFile(), courses);
    return courses;
  }

  async scan(course: Course): Promise<Catalog> {
    const html = await this.html(course.url);
    const roots = parseRoots(html, course, this.baseUrl);
    const resources = new Map<string, Resource>();
    const warnings: string[] = [];

    if (!roots.length) {
      warnings.push('课程菜单中未找到可访问的 Content 内容区，可能为空或尚未开放。');
    }

    const queue = [...roots];
    const visited = new Set<string>();
    for (const root of roots) {
      resources.set(root.id, root);
    }

    while (queue.length) {
      const parent = queue.shift()!;
      if (visited.has(parent.url)) {
        continue;
      }
      visited.add(parent.url);
      if (visited.size > 2_000) {
        warnings.push('目录超过 2000 页，扫描已停止，清单不完整。');
        break;
      }

      try {
        const parsed = parseContent(await this.html(parent.url), parent);
        if (!parsed.recognized) {
          warnings.push(`无法识别内容页：${parent.path.join('/')}`);
        }
        for (const resource of parsed.resources) {
          if (!resources.has(resource.id) || resource.parentId === parent.id) {
            resources.set(resource.id, resource);
          }
          if (resource.kind === 'folder') {
            queue.push(resource);
          }
        }
        for (const next of parsed.next) {
          queue.push({ ...parent, url: next });
        }
      } catch (error) {
        if (error instanceof LoginRequired) {
          throw error;
        }
        warnings.push(`${parent.path.join('/')}: ${(error as Error).message}`);
      }
    }

    const catalog: Catalog = {
      course,
      resources: [...resources.values()],
      scannedAt: new Date().toISOString(),
      warnings,
    };
    await writeJson(catalogFile(course.id), catalog);
    return catalog;
  }

  async cookieHeader(url: string): Promise<string> {
    return this.http.getCookieHeader(url);
  }
}

export async function cachedCourses(): Promise<Course[]> {
  return readJson<Course[]>(getCourseFile(), []);
}

export async function cachedCatalog(courseId: string): Promise<Catalog | undefined> {
  return readJson<Catalog | undefined>(catalogFile(courseId), undefined);
}

export async function findCourse(client: Blackboard, id: string): Promise<Course> {
  const courses = await client.courses();
  const matches = courses.filter(
    c => c.id === id || c.code.toUpperCase() === id.toUpperCase(),
  );
  if (matches.length !== 1) {
    throw new Error(
      matches.length
        ? '课程代码对应多个学期，请使用课程 ID。'
        : '找不到课程，请先调用 list_courses。',
    );
  }
  return matches[0];
}
