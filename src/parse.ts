import { load, type Cheerio, type CheerioAPI } from 'cheerio';
import type { AnyNode } from 'domhandler';
import { key } from './store.js';
import { detectLtiLink, type LtiLaunchMetadata } from './native.js';
import type { Course, Resource } from './types.js';

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();
const INDENT_MARK = '\uE000';

export interface EnrichedCourse extends Course {
  instructors: string[];
  role?: string;
  available: boolean;
}

export interface ResourceAttachmentSummary {
  id: string;
  name: string;
  url: string;
  kind: 'file' | 'link';
  resolvedFileName?: string | null;
  mimeType?: string | null;
  sizeBytes?: number | null;
  etag?: string | null;
  lastModified?: string | null;
}

export interface EnrichedResource extends Resource {
  nativeType?: string;
  lti?: LtiLaunchMetadata;
  attachments?: ResourceAttachmentSummary[];
}

export function urlOf(href: string | undefined, base: string): string | undefined {
  if (!href || /^(#|javascript:|mailto:|data:)/i.test(href.trim())) {
    return undefined;
  }
  try {
    const u = new URL(href.trim(), base);
    return /^https?:$/.test(u.protocol) ? u.href : undefined;
  } catch {
    return undefined;
  }
}

export const isAnnouncement = (url: string): boolean =>
  /(?:announcement|my_announcements)/i.test(new URL(url).pathname + new URL(url).search);

export const isFolder = (url: string): boolean =>
  /\/content\/listContent\.jsp$/i.test(new URL(url).pathname);

export const isFile = (url: string): boolean =>
  /\/(bbcswebdav|cs\/files)\//i.test(new URL(url).pathname);

export function contentId(url: string): string {
  return new URL(url).searchParams.get('content_id') || key(url);
}

export function parseCuhkszTerm(rawText: string): string | undefined {
  const explicit = rawText.match(/\bAY\d{4}[-–]\d{2,4}\s+(?:Term\s+\d|Summer)\b/i)?.[0];
  if (explicit) {
    return explicit.replace(/–/g, '-');
  }
  // CUHKSZ 4-digit term code embedded in course prefix, e.g. "CEC500026104660:" -> "2610" -> "AY2026-27 Term 1"
  const prefixMatch = rawText.match(
    /^\s*[A-Z]{2,8}\d{3,4}[A-Z]?(\d{2})(10|20|30)(?:[A-Z0-9]{0,8})?\s*:/,
  );
  if (!prefixMatch) {
    return undefined;
  }
  const yy = Number.parseInt(prefixMatch[1], 10);
  const termCode = prefixMatch[2];
  const startYear = 2000 + yy;
  const endYearShort = String((yy + 1) % 100).padStart(2, '0');
  const termLabel =
    termCode === '10' ? 'Term 1' : termCode === '20' ? 'Term 2' : 'Summer';
  return `AY${startYear}-${endYearShort} ${termLabel}`;
}

function extractRoleHeading($: CheerioAPI, startNode: Cheerio<AnyNode>): string | undefined {
  const roleRegex =
    /(?:Courses where you are|角色(?:为|是)|具有以下角色的课程)\s*[:：]\s*(.+)$/i;
  const bareRoleRegex =
    /^(Student|Instructor|Teaching Assistant|Grader|Course Builder|Guest)$/i;

  let current = startNode;
  for (let depth = 0; depth < 6 && current.length > 0; depth++) {
    let sibling = current.prev();
    while (sibling.length > 0) {
      if (sibling.is('h2, h3, h4')) {
        const headingText = clean(sibling.text());
        const matched = headingText.match(roleRegex)?.[1] || headingText.match(bareRoleRegex)?.[1];
        if (matched) {
          return clean(matched);
        }
      }
      const nestedHeading = sibling.find('h2, h3, h4').last();
      if (nestedHeading.length > 0) {
        const headingText = clean(nestedHeading.text());
        const matched = headingText.match(roleRegex)?.[1] || headingText.match(bareRoleRegex)?.[1];
        if (matched) {
          return clean(matched);
        }
      }
      sibling = sibling.prev();
    }
    current = current.parent();
  }
  return undefined;
}

function extractInstructors($: CheerioAPI, li: Cheerio<AnyNode>): string[] {
  if (!li.length) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  const pushNames = (raw: string) => {
    for (const part of raw.split(/[;；]+/)) {
      const cleaned = clean(part).replace(/^[;,，]+|[;,，]+$/g, '').trim();
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        result.push(cleaned);
      }
    }
  };

  const nameSpans = li.find('.courseInformation .name');
  if (nameSpans.length > 0) {
    nameSpans.each((_, span) => {
      pushNames($(span).text());
    });
    return result;
  }

  const info = li.find('.courseInformation').first();
  if (info.length > 0) {
    const clone = info.clone();
    clone.find('.courseRole').remove();
    const fallbackText = clean(clone.text()).replace(/^(?:Instructors?|教师|授课教师)\s*[:：]\s*/i, '');
    if (fallbackText) {
      pushNames(fallbackText);
    }
  }
  return result;
}

export function parseCourses(html: string, base: string): EnrichedCourse[] {
  const $ = load(html);
  const courses = new Map<string, EnrichedCourse>();
  const baseOrigin = new URL(base).origin;
  const unavailableSuffixRegex =
    /\s*\(\s*(?:not currently available|currently unavailable|unavailable|当前不可用|不可用)\s*\)\s*$/i;

  $('a[href]').each((_, el) => {
    const url = urlOf($(el).attr('href'), base);
    if (!url) {
      return;
    }
    const u = new URL(url);
    if (
      !/\/execute\/launcher$/.test(u.pathname) ||
      u.searchParams.get('type') !== 'Course' ||
      u.origin !== baseOrigin
    ) {
      return;
    }
    const id = u.searchParams.get('id');
    if (!id) {
      return;
    }

    const rawText = clean($(el).text());
    const term = parseCuhkszTerm(rawText);
    let name = rawText.replace(
      /^[A-Z]{2,8}\d{3,4}[A-Z]?\d{2}(?:10|20|30)[A-Z0-9]{0,8}:\s*|^[A-Z]+\d{10,}:\s*/,
      '',
    );

    const li = $(el).closest('li');
    let available = true;
    if (unavailableSuffixRegex.test(name)) {
      available = false;
      name = name.replace(unavailableSuffixRegex, '').trim();
    } else if (li.length > 0) {
      if (li.hasClass('unavailable') || li.find('.unavailable, .courseUnavailable').length > 0) {
        available = false;
      } else {
        const liClone = li.clone();
        liClone.find('.courseInformation').remove();
        if (
          /\(\s*(?:not currently available|currently unavailable|unavailable|当前不可用|不可用)\s*\)/i.test(
            liClone.text(),
          )
        ) {
          available = false;
        }
      }
    }

    const prefixCode = rawText.match(/^\s*([A-Z]{2,8}\d{4})\b/)?.[1];
    const code =
      name.match(/\b[A-Z]{2,8}\d{4}\b/)?.[0] ||
      prefixCode ||
      rawText.match(/^([A-Z]{2,8}\d{4})/)?.[1] ||
      id;

    const instructors = extractInstructors($, li);
    const role = extractRoleHeading($, li.length > 0 ? li : $(el));

    courses.set(id, {
      id,
      name,
      code,
      ...(term ? { term } : {}),
      url,
      instructors,
      ...(role ? { role } : {}),
      available,
    });
  });

  return [...courses.values()];
}

export function parseRoots(html: string, course: Course, base: string): Resource[] {
  const $ = load(html);
  const roots = new Map<string, Resource>();
  $(
    '#courseMenuPalette_contents a[href], #courseMenuPalette a[href], nav[aria-label="Course Menu"] a[href]',
  ).each((_, el) => {
    const url = urlOf($(el).attr('href'), base);
    if (
      !url ||
      !isFolder(url) ||
      isAnnouncement(url) ||
      new URL(url).searchParams.get('course_id') !== course.id
    ) {
      return;
    }
    const name = clean($(el).text());
    const id = `${course.id}:${contentId(url)}`;
    roots.set(id, { id, courseId: course.id, name, kind: 'folder', url, path: [name] });
  });
  return [...roots.values()];
}

export function pageText(html: string, base: string): string {
  const $ = load(html);
  $('script,style,form,input,button,textarea,select,.contextMenuContainer').remove();

  $('img').each((_, el) => {
    const img = $(el);
    if (img.hasClass('item_icon')) {
      img.remove();
      return;
    }
    const rawSrc = img.attr('src');
    const resolved = urlOf(rawSrc, base);
    if (resolved && /\/images\/ci\//i.test(new URL(resolved).pathname)) {
      img.remove();
      return;
    }
    const alt = clean(img.attr('alt') || img.attr('title') || '');
    let fallbackName = '';
    if (!alt && resolved) {
      const seg = new URL(resolved).pathname.split('/').filter(Boolean).pop() || '';
      try {
        fallbackName = decodeURIComponent(seg).trim();
      } catch {
        fallbackName = seg.trim();
      }
    }
    const label = alt || fallbackName;
    img.replaceWith(label ? ` [图片: ${label}] ` : ' [图片] ');
  });

  $('a[href]').each((_, el) => {
    const url = urlOf($(el).attr('href'), base);
    if (url) {
      const label = clean($(el).text());
      $(el).replaceWith(label ? `${label} (${url})` : url);
    }
  });

  $('br').replaceWith('\n');

  $('tr').each((_, trEl) => {
    const tr = $(trEl);
    if (tr.find('table').length > 0) {
      return;
    }
    const cells = tr.children('th, td');
    if (cells.length > 1) {
      const rowText = cells
        .toArray()
        .map(cell => clean($(cell).text()))
        .join(' | ');
      if (rowText.replace(/\|/g, '').trim()) {
        tr.replaceWith(`\n${rowText}\n`);
      }
    }
  });

  $('li').each((_, liEl) => {
    const li = $(liEl);
    const depth = Math.max(0, li.parents('ul, ol').length - 1);
    const parentList = li.parent();
    let bullet = '- ';
    if (parentList.is('ol')) {
      const idx = parentList.children('li').index(liEl);
      bullet = `${idx >= 0 ? idx + 1 : 1}. `;
    }
    li.prepend(`\n${INDENT_MARK.repeat(depth)}${bullet}`);
    li.append('\n');
  });

  $('p,div,h1,h2,h3,h4,h5,h6,pre,tr,table,blockquote').prepend('\n').append('\n');

  return $.root()
    .text()
    .split('\n')
    .map(rawLine => {
      let indent = 0;
      let idx = 0;
      while (idx < rawLine.length && rawLine[idx] === INDENT_MARK) {
        indent++;
        idx++;
      }
      const rest = clean(rawLine.slice(idx).replaceAll(INDENT_MARK, ''));
      if (!rest || rest === '-' || /^\d+\.$/.test(rest)) {
        return '';
      }
      return `${'  '.repeat(indent)}${rest}`;
    })
    .filter(Boolean)
    .join('\n');
}

export function parseContent(
  html: string,
  parent: Resource,
): { resources: EnrichedResource[]; next: string[]; recognized: boolean } {
  const $ = load(html);
  const resources: EnrichedResource[] = [];
  const nodes = $('li[id^="contentListItem:"]');
  const parentOrigin = new URL(parent.url).origin;

  nodes.each((_, el) => {
    const item = $(el);
    const rawId = (item.attr('id') || '').replace('contentListItem:', '');
    const id = `${parent.courseId}:${rawId}`;
    const name = clean(item.find('h3').first().text()) || rawId;
    const titleLink = urlOf(item.find('h3 a[href]').first().attr('href'), parent.url);
    if (titleLink && isAnnouncement(titleLink)) {
      return;
    }

    const rawIconAlt = clean(item.find('img.item_icon, .item_icon img').first().attr('alt') || '');
    const nativeType = rawIconAlt || undefined;
    const lti =
      detectLtiLink(titleLink, parent.url, { nativeType, title: name }) || undefined;
    const body = pageText(item.find('.details').html() || '', parent.url);

    const links = new Map<string, { name: string; url: string; file: boolean }>();
    item
      .find(
        '.details a[href], .details img[src], .details iframe[src], .details video[src], .details source[src]',
      )
      .each((_, anchor) => {
        const url = urlOf($(anchor).attr('href') || $(anchor).attr('src'), parent.url);
        if (
          !url ||
          url === titleLink ||
          isAnnouncement(url) ||
          isFolder(url) ||
          /\/images\/ci\//.test(new URL(url).pathname)
        ) {
          return;
        }
        const label =
          clean($(anchor).text()).replace(/\s*\([^)]*(?:KB|MB|GB|bytes)[^)]*\)\s*$/i, '') ||
          $(anchor).attr('alt') ||
          decodeURIComponent(new URL(url).pathname.split('/').pop() || 'attachment');
        links.set(url, {
          name: label,
          url,
          file: isFile(url) && new URL(url).origin === parentOrigin,
        });
      });

    const attachments: ResourceAttachmentSummary[] = [...links.values()].map(link => ({
      id: `${id}:attachment:${key(link.url)}`,
      name: link.name,
      url: link.url,
      kind: link.file ? 'file' : 'link',
    }));

    const base = {
      id,
      courseId: parent.courseId,
      parentId: parent.id,
      name,
      url: titleLink || parent.url,
      path: [...parent.path, name],
      ...(nativeType ? { nativeType } : {}),
      ...(lti ? { lti } : {}),
      ...(attachments.length > 0 ? { attachments } : {}),
    };

    if (titleLink && isFolder(titleLink)) {
      if (new URL(titleLink).searchParams.get('course_id') !== parent.courseId) {
        resources.push({
          ...base,
          kind: 'link',
          ...(body ? { body } : {}),
          reason: '跨课程内容链接；请从该课程下载。',
        });
      } else {
        resources.push({ ...base, kind: 'folder', body });
      }
    } else if (titleLink && isFile(titleLink)) {
      resources.push({ ...base, kind: 'file', downloadUrl: titleLink, body });
    } else if (body || !titleLink) {
      // Single merged node (no id:link duplicate fission); retains ID courseId:contentId and download.ts .txt receipt compatibility.
      resources.push({ ...base, kind: 'page', body: body || name });
    } else {
      const isSameOriginInteractive =
        new URL(titleLink).origin === parentOrigin &&
        /\/webapps\//.test(new URL(titleLink).pathname);
      resources.push({
        ...base,
        kind: isSameOriginInteractive ? 'unsupported' : 'link',
        reason: '保存入口链接；不自动操作测验、作业提交或第三方工具。',
      });
    }

    for (const link of links.values()) {
      resources.push({
        id: `${id}:attachment:${key(link.url)}`,
        courseId: parent.courseId,
        parentId: id,
        name: link.name,
        kind: link.file ? 'file' : 'link',
        url: link.url,
        downloadUrl: link.file ? link.url : undefined,
        path: [...parent.path, name, link.name],
      });
    }
  });

  const next: string[] = [];
  $('a[href]').each((_, el) => {
    const name = clean($(el).text());
    const rel = $(el).attr('rel');
    if (rel !== 'next' && !/^(Next|下一页|Show All|全部显示)$/i.test(name)) {
      return;
    }
    const url = urlOf($(el).attr('href'), parent.url);
    if (
      url &&
      isFolder(url) &&
      contentId(url) === contentId(parent.url) &&
      new URL(url).searchParams.get('course_id') === parent.courseId
    ) {
      next.push(url);
    }
  });

  const recognized =
    nodes.length > 0 ||
    $('#content_listContainer').length > 0 ||
    $('.noItems').length > 0 ||
    /No items|此处没有|没有内容/i.test($('#content').text());

  return { resources, next, recognized };
}
