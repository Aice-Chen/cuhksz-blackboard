import { request, chromium, type APIRequestContext } from 'playwright';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config, dataDir, key, readJson, writeJson } from './store.js';
import { parseCourses, parseRoots, parseContent, isAnnouncement } from './parse.js';
import { LoginRequired, type Catalog, type Course, type Resource } from './types.js';
import { isCourseAnnouncementUrl } from './announcement-parser.js';
import { isAssignmentView } from './native.js';
import { errorMessage } from './errors.js';
import { stateFile, looksLikeLogin, isAuthenticatedPage, saveSession, recoverSession, type SessionState } from './session.js';
export { stateFile, looksLikeLogin } from './session.js';

export const courseFile = path.join(dataDir, 'courses.json');
export const catalogFile = (id: string) => path.join(dataDir, 'catalogs', key(id) + '.json');
export class Blackboard {
  private valid = false;
  private invalid = new WeakSet<APIRequestContext>();
  private refreshing?: Promise<void>;
  private retired: APIRequestContext[] = [];
  private constructor(public http: APIRequestContext, public baseUrl: string, private baseline: SessionState) {}
  static async open(): Promise<Blackboard> {
    await fs.access(stateFile).catch(() => { throw new LoginRequired(); });
    const cfg = await config();
    const baseline = await readJson<SessionState>(stateFile, { cookies: [], origins: [] });
    return new Blackboard(await request.newContext({ storageState: baseline, timeout: 60000, userAgent: 'Mozilla/5.0 BlackboardContentSync/0.1.8' }), cfg.baseUrl, baseline);
  }
  async close() {
    try { if (this.valid && !this.invalid.has(this.http)) await saveSession(this.baseline, await this.http.storageState(), this.baseUrl); }
    finally { await Promise.all([this.http, ...this.retired].map(http => http.dispose())); }
  }
  async withSession<T>(action: () => Promise<T>): Promise<T> {
    const original = this.http;
    try { return await action(); }
    catch (e) {
      if (!(e instanceof LoginRequired)) throw e;
      this.invalid.add(original);
      if (this.http === original) {
        this.valid = false;
        if (!this.refreshing) this.refreshing = this.refreshSession().finally(() => { this.refreshing = undefined; });
        await this.refreshing;
      }
      try { return await action(); }
      catch (error) { if (error instanceof LoginRequired) { this.valid = false; this.invalid.add(this.http); } throw error; }
    }
  }
  private async refreshSession() {
    const result = await recoverSession(this.baseline);
    if (!result.authenticated) {
      if (result.connection === 'unavailable') throw new Error(result.message);
      throw new LoginRequired();
    }
    const baseline = await readJson<SessionState>(stateFile, { cookies: [], origins: [] });
    const http = await request.newContext({ storageState: baseline, timeout: 60000, userAgent: 'Mozilla/5.0 BlackboardContentSync/0.1.8' });
    this.retired.push(this.http); this.http = http; this.baseline = baseline; this.valid = true;
  }
  async html(url: string): Promise<string> {
    if (new URL(url).origin !== new URL(this.baseUrl).origin || isAnnouncement(url)) throw new Error('仅扫描当前 Blackboard 的课程 Content');
    return this.withSession(() => this.readHtml(url)).catch(error => { if (error instanceof LoginRequired) throw error; throw new Error(errorMessage(error)); });
  }
  async announcementHtml(url: string, courseId: string): Promise<string> {
    if (!isCourseAnnouncementUrl(url, this.baseUrl, courseId)) throw new Error('只允许读取指定课程的公告列表。');
    return this.withSession(() => this.readHtml(url, courseId)).catch(error => { if (error instanceof LoginRequired) throw error; throw new Error(errorMessage(error)); });
  }
  async assignmentHtml(url: string, courseId: string, contentId: string): Promise<string> {
    return this.withSession(() => this.readAssignmentHtml(url, courseId, contentId));
  }
  private async readAssignmentHtml(url: string, courseId: string, contentId: string): Promise<string> {
    // Validate every redirect before sending the next request; never follow an action URL.
    for (let redirects = 0; redirects < 5; redirects++) {
      if (!isAssignmentView(url, this.baseUrl, courseId, contentId)) throw new Error('只允许读取指定作业的查看页面。');
      const response = await this.http.get(url, { maxRedirects: 0, timeout: 20000 });
      try {
        if (response.status() >= 300 && response.status() < 400) {
          const location = response.headers().location;
          if (!location) throw new Error('作业页面跳转缺少目标。');
          const next = new URL(location, url).href;
          if (looksLikeLogin('', next, this.baseUrl)) throw new LoginRequired();
          if (!isAssignmentView(next, this.baseUrl, courseId, contentId)) throw new Error('作业页面跳转到未支持的地址，已停止。');
          url = next; continue;
        }
        const text = await response.text();
        if (response.status() === 401 || looksLikeLogin(text, response.url(), this.baseUrl)) throw new LoginRequired();
        if (!response.ok()) throw new Error(`读取作业失败（HTTP ${response.status()}）`);
        if (isAuthenticatedPage(text, response.url(), this.baseUrl)) this.valid = true;
        return text;
      } finally { await response.dispose(); }
    }
    throw new Error('作业页面跳转次数超过上限。');
  }
  private async readHtml(url: string, announcementCourse?: string): Promise<string> {
    const response = await this.http.get(url, announcementCourse ? { timeout: 20000 } : {});
    try {
      const text = await response.text();
      if (looksLikeLogin(text, response.url(), this.baseUrl) || response.status() === 401) throw new LoginRequired();
      if (!response.ok()) throw new Error(`读取资源失败（HTTP ${response.status()}）`);
      if (isAuthenticatedPage(text, response.url(), this.baseUrl)) this.valid = true;
      if (announcementCourse && !isCourseAnnouncementUrl(response.url(), this.baseUrl, announcementCourse)) throw new Error('公告页面跳转到了其他页面，未继续解析。');
      return text;
    } finally { await response.dispose(); }
  }
  async courses(): Promise<Course[]> {
    const url = new URL('/webapps/portal/execute/tabs/tabAction?tab_tab_group_id=_2_1', this.baseUrl).href;
    const html = await this.html(url);
    let courses = parseCourses(html, this.baseUrl);
    if (!courses.length) {
      // Original Learn sometimes renders course modules using DWR after the HTML response.
      const cfg = await config();
      const browser = await chromium.launch({ headless: true, channel: cfg.browserChannel === 'chromium' ? undefined : cfg.browserChannel });
      try {
        const baseline = await this.http.storageState();
        const context = await browser.newContext({ storageState: baseline });
        const page = await context.newPage(); await page.goto(url, { waitUntil: 'domcontentloaded' });
        await page.locator('a[href*="type=Course"][href*="launcher"]').first().waitFor({ timeout: 20000 }).catch(() => {});
        const rendered = await page.content();
        if (looksLikeLogin(rendered, page.url(), this.baseUrl)) throw new LoginRequired();
        courses = parseCourses(rendered, this.baseUrl);
        if (!courses.length && !/action=logout/.test(rendered)) throw new LoginRequired();
        if (isAuthenticatedPage(rendered, page.url(), this.baseUrl)) await saveSession(baseline, await context.storageState({ indexedDB: true }), this.baseUrl, { browserState: true });
      } finally { await browser.close(); }
    }
    if (!courses.length) throw new Error('未找到可访问课程：可能没有课程，或 Blackboard 页面结构已变化。');
    await writeJson(courseFile, courses); return courses;
  }
  async scan(course: Course): Promise<Catalog> {
    const html = await this.html(course.url);
    const roots = parseRoots(html, course, this.baseUrl);
    const resources = new Map<string, Resource>(); const warnings: string[] = [];
    if (!roots.length) warnings.push('课程菜单中未找到可访问的 Content 内容区，可能为空或尚未开放。');
    const queue = [...roots]; const visited = new Set<string>();
    for (const root of roots) resources.set(root.id, root);
    while (queue.length) {
      const parent = queue.shift()!;
      if (visited.has(parent.url)) continue;
      visited.add(parent.url);
      if (visited.size > 2000) { warnings.push('目录超过 2000 页，扫描已停止，清单不完整。'); break; }
      try {
        const parsed = parseContent(await this.html(parent.url), parent);
        if (!parsed.recognized) warnings.push(`无法识别内容页：${parent.path.join('/')}`);
        for (const resource of parsed.resources) {
          if (!resources.has(resource.id) || resource.parentId === parent.id) resources.set(resource.id, resource);
          if (resource.kind === 'folder') queue.push(resource);
        }
        for (const next of parsed.next) queue.push({ ...parent, url: next });
      } catch (error) {
        if (error instanceof LoginRequired) throw error;
        warnings.push(`${parent.path.join('/')}: ${(error as Error).message}`);
      }
    }
    const catalog: Catalog = { course, resources: [...resources.values()], scannedAt: new Date().toISOString(), warnings };
    await writeJson(catalogFile(course.id), catalog); return catalog;
  }
  async cookieHeader(url: string): Promise<string> {
    const state = await this.http.storageState(); const u = new URL(url);
    return state.cookies.filter(c => {
      const domain = c.domain.replace(/^\./, '');
      const domainMatch = u.hostname === domain || (c.domain.startsWith('.') && u.hostname.endsWith('.' + domain));
      const pathMatch = u.pathname === c.path || u.pathname.startsWith(c.path.endsWith('/') ? c.path : c.path + '/');
      return domainMatch && pathMatch && (!c.secure || u.protocol === 'https:') && (c.expires <= 0 || c.expires > Date.now()/1000);
    }).sort((a, b) => b.path.length - a.path.length).map(c => `${c.name}=${c.value}`).join('; ');
  }
}
export async function cachedCourses(): Promise<Course[]> { return readJson<Course[]>(courseFile, []); }
export async function cachedCatalog(courseId: string): Promise<Catalog | undefined> { return readJson<Catalog | undefined>(catalogFile(courseId), undefined); }
export async function findCourse(client: Blackboard, id: string): Promise<Course> {
  const courses = await client.courses();
  const matches = courses.filter(c => c.id === id || c.code.toUpperCase() === id.toUpperCase());
  if (matches.length !== 1) throw new Error(matches.length ? '课程代码对应多个学期，请使用课程 ID。' : '找不到课程，请先调用 list_courses。');
  return matches[0];
}
