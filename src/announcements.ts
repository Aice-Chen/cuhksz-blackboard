import { Blackboard } from './blackboard.js';
import { announcementUrl, parseAnnouncements } from './announcement-parser.js';
import { forEachConcurrent } from './concurrency.js';
import { LoginRequired, type Announcement, type Course } from './types.js';

export async function readCourseAnnouncements(client: Blackboard, course: Course) {
  const queue = [announcementUrl(client.baseUrl, course.id)];
  const seen = new Set<string>(), items = new Map<string, Announcement>(), warnings: string[] = [];
  let complete = true;
  for (let page = 0; queue.length && page < 50; page++) {
    const url = queue.shift()!;
    const canonical = new URL(url); canonical.hash = ''; canonical.searchParams.sort();
    if (seen.has(canonical.href)) { complete = false; warnings.push('公告分页重复，已停止重复读取。'); continue; }
    seen.add(canonical.href);
    try {
      const parsed = parseAnnouncements(await client.announcementHtml(url, course.id), url, course.id);
      complete = complete && parsed.complete;
      warnings.push(...parsed.warnings);
      if (!parsed.recognized) { complete = false; break; }
      for (const item of parsed.announcements) if (!items.has(item.id)) items.set(item.id, item);
      queue.push(...parsed.next);
    } catch (error) {
      if (error instanceof LoginRequired) throw error;
      const message = (error as Error).message;
      // Do not expose raw HTTP call logs/headers in tool responses.
      warnings.push(/^(读取资源失败|公告页面跳转|只允许读取)/.test(message) ? message : '读取公告页面失败，请检查网络后重试。');
      complete = false; break;
    }
  }
  if (queue.length) { complete = false; warnings.push('公告超过 50 页，结果不完整。'); }
  return { course, announcements: [...items.values()], complete, warnings: [...new Set(warnings)] };
}
function selectCourses(courses: Course[], courseId?: string) {
  if (!courseId) return courses;
  const matches = courses.filter(c => c.id === courseId || c.code.toUpperCase() === courseId.toUpperCase());
  if (matches.length !== 1) throw new Error(matches.length ? '课程代码对应多个学期，请使用课程 ID。' : '找不到课程，请先调用 list_courses。');
  return matches;
}
export async function listAnnouncements(courseId?: string, offset = 0, limit = 50) {
  if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 200) throw new Error('offset 必须非负；limit 必须为 1 至 200 的整数。');
  const client = await Blackboard.open();
  try {
    const courses = selectCourses(await client.courses(), courseId);
    const results: Awaited<ReturnType<typeof readCourseAnnouncements>>[] = new Array(courses.length);
    await forEachConcurrent(courses, 4, async (course, index) => {
      try { results[index] = await readCourseAnnouncements(client, course); }
      catch (error) {
        if (!(error instanceof LoginRequired)) throw error;
        results[index] = { course, announcements: [], complete: false, warnings: [error.message] };
      }
    });
    const all = results.flatMap(r => r.announcements).sort((a, b) =>
      (b.postedAt ? Date.parse(b.postedAt) : -Infinity) - (a.postedAt ? Date.parse(a.postedAt) : -Infinity) || a.id.localeCompare(b.id));
    return {
      scannedAt: new Date().toISOString(), complete: results.every(r => r.complete), total: all.length,
      courses: results.map(r => ({ course: r.course, count: r.announcements.length, status: r.complete ? 'complete' : r.announcements.length ? 'partial' : 'failed', warnings: r.warnings })),
      announcements: all.slice(offset, offset + limit).map(({ body, links, ...a }) => ({ ...a, excerpt: body.slice(0, 300), attachmentCount: links.filter(l => l.kind === 'attachment').length, linkCount: links.length })),
      nextOffset: offset + limit < all.length ? offset + limit : null,
    };
  } finally { await client.close(); }
}
export async function getAnnouncement(courseId: string, announcementId: string) {
  if (!courseId || !announcementId) throw new Error('需要 course_id 和公告列表返回的 announcement_id。');
  const client = await Blackboard.open();
  try {
    const [course] = selectCourses(await client.courses(), courseId);
    const id = announcementId.startsWith(course.id + ':') ? announcementId : /^_\d+_\d+$/.test(announcementId) ? `${course.id}:${announcementId}` : '';
    if (!id) throw new Error('公告 ID 与课程不匹配，请使用列表返回的 ID。');
    const result = await readCourseAnnouncements(client, course);
    const announcement = result.announcements.find(a => a.id === id);
    if (!announcement) throw new Error(result.complete ? '未找到该公告；公告可能已删除或不再可见，请刷新列表。' : '公告读取不完整，暂时无法确认该公告是否存在。' + result.warnings.join(' '));
    return { course, announcement, scannedAt: new Date().toISOString(), complete: result.complete, warnings: result.warnings };
  } finally { await client.close(); }
}
