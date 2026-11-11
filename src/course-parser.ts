import { load } from 'cheerio';
import { isFile, isFolder, pageText, urlOf } from './parse.js';
import { assignmentRef, nativeId } from './native.js';
import { announcementDate } from './announcement-parser.js';
import type { Course } from './types.js';

const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
export function parseCourseEntries(html: string, course: Course) {
  const $ = load(html), entries: any[] = [], modules: any[] = [], warnings: string[] = [];
  const nativeMenu = $('#courseMenuPalette_contents');
  const menu = nativeMenu.length ? nativeMenu.first() : $('nav[aria-label="Course Menu"]').first();
  menu.find('a[href]').each((_, el) => {
    const a = $(el), rawHref = a.attr('href') || '', url = urlOf(rawHref, course.url);
    const u = url ? new URL(url) : null;
    const sameCourse = u?.origin === new URL(course.url).origin && u.searchParams.get('course_id') === course.id;
    const content = !!url && sameCourse && isFolder(url);
    const type = content ? 'content_area' : !u ? 'unsupported' : u.origin !== new URL(course.url).origin ? 'external' :
      sameCourse && u.searchParams.has('tool_id') ? 'tool' : sameCourse && u.searchParams.has('toc_id') ? 'course_link' : 'link';
    const nativeEntryId = a.closest('[id^="paletteItem:"]').attr('id')?.replace('paletteItem:', '') || null;
    entries.push({ id: nativeEntryId ? `${course.id}:${nativeEntryId}` : null, nativeId: nativeEntryId, courseId: course.id,
      title: clean(a.text()), type, sourceUrl: url || null,
      contentId: content ? u!.searchParams.get('content_id') : null, toolId: u?.searchParams.get('tool_id') || null,
      readTool: content ? 'list_resources' : null,
      resourceId: content ? `${course.id}:${u!.searchParams.get('content_id')}` : null,
      support: content ? 'read' : 'entry_only' });
  });
  $('[id^="module:"]').each((_, el) => {
    const node = $(el), id = node.attr('id')!.slice('module:'.length);
    if (!nativeId.test(id)) return;
    const readTool = id === '_58_1' ? 'list_todo' : id === '_1_1' ? 'list_announcements' : null;
    modules.push({ id, title: clean(node.find('h2, h3, .portletTitle').first().text()), type: 'module',
      sourceUrl: course.url, readTool, support: readTool ? 'read' : 'entry_only' });
  });
  if (!menu.length) warnings.push('未识别到课程菜单，不能确认入口列表完整。');
  if (menu.length && !entries.length) warnings.push('课程菜单未找到可解析入口。');
  return { entries, modules, complete: warnings.length === 0, warnings };
}

export function parseAssignment(html: string, sourceUrl: string, courseId: string) {
  const $ = load(html), warnings: string[] = [];
  const ref = assignmentRef(sourceUrl, sourceUrl, courseId);
  if (!ref) throw new Error('作业地址无效。');
  const upload = $('#stepcontent1 #instructions .field').first();
  const review = $('#inlineGrader #instructionId').first();
  const instructions = upload.length ? upload : review;
  const view = upload.length ? 'upload' : review.length && $('#assignmentInfo').length ? 'submission_history' : 'unknown';
  const metadata: { label: string; value: string }[] = [];
  $('#stepcontent1 #metadata .metaSection').each((_, el) => {
    const field = $(el).find('.metaField').clone(); field.find('span,br').before(' ');
    metadata.push({ label: clean($(el).find('.metaLabel').text()), value: clean(field.text()) });
  });
  $('#assignmentInfo h3').each((_, el) => {
    const values = $(el).nextUntil('h3').filter('p');
    if (values.length) metadata.push({ label: clean($(el).text()), value: clean(values.text()) });
  });
  const points = clean($('#aggregateGrade_pointsPossible').text());
  if (points) metadata.push({ label: 'Points Possible', value: points.replace(/^\//, '') });
  const dueAtRaw = metadata.find(m => /^(Due Date|截止日期|到期日期)$/i.test(m.label))?.value || null;
  const dueAt = dueAtRaw ? announcementDate(dueAtRaw) || announcementDate(dueAtRaw + ' CST') : null;
  if (dueAtRaw && !dueAt) warnings.push('系统截止时间格式未识别，已保留原文。');
  const links = new Map<string, { name: string; url: string; type: string }>();
  instructions.add($('#assignmentInfo')).find('a[href],img[src],iframe[src],video[src],audio[src],source[src]').each((_, el) => {
    const a = $(el), url = urlOf(a.attr('href') || a.attr('src'), sourceUrl);
    if (!url) return;
    const u = new URL(url); if (u.username || u.password) return;
    links.set(url, { name: clean(a.text()) || a.attr('alt') || decodeURIComponent(u.pathname.split('/').pop() || 'link'), url,
      type: isFile(url) && u.origin === new URL(sourceUrl).origin ? 'file' : el.name === 'img' ? 'image' : 'link' });
  });
  const submissionFiles: { name: string; url: string; attemptId: string | null; fileId: string | null }[] = [];
  $('#currentAttempt_submissionList a.dwnldBtn[href]').each((_, el) => {
    const a = $(el), url = urlOf(a.attr('href'), sourceUrl); if (!url) return;
    const u = new URL(url);
    if (u.origin !== new URL(sourceUrl).origin || u.pathname !== '/webapps/assignment/download' || u.searchParams.get('course_id') !== courseId) return;
    submissionFiles.push({ name: clean(a.closest('li').find('a.attachment').text()) || u.searchParams.get('fileName') || 'file', url,
      attemptId: u.searchParams.get('attempt_id'), fileId: u.searchParams.get('file_id') });
  });
  if (view === 'unknown') warnings.push('未识别作业说明或提交历史页面，不能确认内容完整。');
  const title = clean($('#pageTitleText').text()).replace(/^(?:Upload Assignment|Review Submission History)\s*:\s*/i, '') || null;
  if (!title) warnings.push('未识别作业标题。');
  return { ...ref, title, view, body: instructions.length ? pageText(instructions.html() || '', sourceUrl) : '', metadata,
    dueAt, dueAtRaw, dueAtPrecision: dueAt ? (/\d:\d{2}:\d{2}/.test(dueAtRaw!) ? 'second' : 'minute') : null,
    links: [...links.values()],
    submission: { status: null, scope: 'displayed_attempt',
      attemptId: [...new Set(submissionFiles.map(f => f.attemptId).filter(Boolean))].length === 1 ? submissionFiles[0].attemptId : null,
      submittedAtRaw: clean($('#currentAttempt_label .dateStamp').text()) || null,
      files: submissionFiles, note: '仅返回当前页面显示的记录；不推断提交状态，不枚举全部尝试。' },
    complete: warnings.length === 0, warnings };
}
