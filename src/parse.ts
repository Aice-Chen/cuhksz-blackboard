import { load } from 'cheerio';
import { key } from './store.js';
import type { Course, Resource } from './types.js';

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
export function urlOf(href: string | undefined, base: string): string | undefined {
  if (!href || /^(#|javascript:|mailto:|data:)/i.test(href.trim())) return;
  try { const u = new URL(href.trim(), base); return /^https?:$/.test(u.protocol) ? u.href : undefined; } catch { return; }
}
export const isAnnouncement = (url: string) => /(?:announcement|my_announcements)/i.test(new URL(url).pathname + new URL(url).search);
export const isFolder = (url: string) => /\/content\/listContent\.jsp$/i.test(new URL(url).pathname);
export const isFile = (url: string) => /\/(bbcswebdav|cs\/files)\//i.test(new URL(url).pathname);
export function contentId(url: string): string { return new URL(url).searchParams.get('content_id') || key(url); }
export function parseCourses(html: string, base: string): Course[] {
  const $ = load(html); const courses = new Map<string, Course>();
  $('a[href]').each((_, el) => {
    const url = urlOf($(el).attr('href'), base); if (!url) return;
    const u = new URL(url);
    if (!/\/execute\/launcher$/.test(u.pathname) || u.searchParams.get('type') !== 'Course' || u.origin !== new URL(base).origin) return;
    const id = u.searchParams.get('id'); if (!id) return;
    const name = clean($(el).text()).replace(/^[A-Z]+\d{10,}:\s*/, '');
    courses.set(id, { id, name, code: name.match(/\b[A-Z]{2,8}\d{4}\b/)?.[0] || id,
      term: name.match(/AY\d{4}[-–]\d{2,4}\s+Term\s+\d/i)?.[0], url });
  });
  return [...courses.values()];
}
export function parseRoots(html: string, course: Course, base: string): Resource[] {
  const $ = load(html); const roots = new Map<string, Resource>();
  $('#courseMenuPalette_contents a[href], #courseMenuPalette a[href], nav[aria-label="Course Menu"] a[href]').each((_, el) => {
    const url = urlOf($(el).attr('href'), base);
    if (!url || !isFolder(url) || isAnnouncement(url) || new URL(url).searchParams.get('course_id') !== course.id) return;
    const name = clean($(el).text()); const id = `${course.id}:${contentId(url)}`;
    roots.set(id, { id, courseId: course.id, name, kind: 'folder', url, path: [name] });
  });
  return [...roots.values()];
}
export function pageText(html: string, base: string): string {
  const $ = load(html);
  $('script,style,form,input,button,.contextMenuContainer').remove();
  $('a[href]').each((_, el) => { const url = urlOf($(el).attr('href'), base); if (url) $(el).replaceWith(`${clean($(el).text())} (${url})`); });
  $('br').replaceWith('\n'); $('p,div,li,h1,h2,h3,h4,pre,tr').append('\n');
  return $.root().text().split('\n').map(clean).filter(Boolean).join('\n');
}
export function parseContent(html: string, parent: Resource): { resources: Resource[]; next: string[]; recognized: boolean } {
  const $ = load(html); const resources: Resource[] = [];
  const nodes = $('li[id^="contentListItem:"]');
  nodes.each((_, el) => {
    const item = $(el); const rawId = (item.attr('id') || '').replace('contentListItem:', '');
    const id = `${parent.courseId}:${rawId}`;
    const name = clean(item.find('h3').first().text()) || rawId;
    const titleLink = urlOf(item.find('h3 a[href]').first().attr('href'), parent.url);
    if (titleLink && isAnnouncement(titleLink)) return;
    const body = pageText(item.find('.details').html() || '', parent.url);
    const base = { id, courseId: parent.courseId, parentId: parent.id, name, url: titleLink || parent.url, path: [...parent.path, name] };
    if (titleLink && isFolder(titleLink)) {
      if (new URL(titleLink).searchParams.get('course_id') !== parent.courseId) {
        resources.push({ ...base, kind: 'link', reason: '跨课程内容链接；请从该课程下载。' });
      } else resources.push({ ...base, kind: 'folder', body });
    } else if (titleLink && isFile(titleLink)) {
      resources.push({ ...base, kind: 'file', downloadUrl: titleLink, body });
    } else {
      if (body || !titleLink) resources.push({ ...base, kind: 'page', body: body || name });
      if (titleLink) resources.push({ ...base, id: body ? id + ':link' : id,
        kind: /\/webapps\//.test(new URL(titleLink).pathname) && new URL(titleLink).origin === new URL(parent.url).origin ? 'unsupported' : 'link',
        reason: '保存入口链接；不自动操作测验、作业提交或第三方工具。' });
    }
    const links = new Map<string, { name: string; url: string; file: boolean }>();
    item.find('.details a[href], .details img[src], .details iframe[src], .details video[src], .details source[src]').each((_, anchor) => {
      const url = urlOf($(anchor).attr('href') || $(anchor).attr('src'), parent.url);
      if (!url || url === titleLink || isAnnouncement(url) || isFolder(url) || /\/images\/ci\//.test(new URL(url).pathname)) return;
      const label = clean($(anchor).text()).replace(/\s*\([^)]*(?:KB|MB|GB|bytes)[^)]*\)\s*$/i, '') || $(anchor).attr('alt') || decodeURIComponent(new URL(url).pathname.split('/').pop() || 'attachment');
      links.set(url, { name: label, url, file: isFile(url) && new URL(url).origin === new URL(parent.url).origin });
    });
    for (const link of links.values()) resources.push({ id: id + ':attachment:' + key(link.url), courseId: parent.courseId,
      parentId: id, name: link.name, kind: link.file ? 'file' : 'link', url: link.url,
      downloadUrl: link.file ? link.url : undefined, path: [...parent.path, name, link.name] });
  });
  const next: string[] = [];
  $('a[href]').each((_, el) => {
    const name = clean($(el).text()); const rel = $(el).attr('rel');
    if (rel !== 'next' && !/^(Next|下一页|Show All|全部显示)$/i.test(name)) return;
    const url = urlOf($(el).attr('href'), parent.url);
    if (url && isFolder(url) && contentId(url) === contentId(parent.url) && new URL(url).searchParams.get('course_id') === parent.courseId) next.push(url);
  });
  return { resources, next, recognized: nodes.length > 0 || $('#content_listContainer').length > 0 || $('.noItems').length > 0 || /No items|此处没有|没有内容/i.test($('#content').text()) };
}
