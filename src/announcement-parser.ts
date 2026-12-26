import { load } from 'cheerio';
import { isFile, pageText, urlOf } from './parse.js';
import type { Announcement, AnnouncementLink } from './types.js';

const endpoint = '/webapps/blackboard/execute/announcement';
const clean = (text: string): string => text.replace(/\s+/g, ' ').trim();
const postedLabel = /^(?:Posted on\s*[:：]|发布时间\s*[:：]|发布于\s*[:：])/i;

const ENGLISH_MONTHS: Record<string, number> = {
  january: 1,
  jan: 1,
  february: 2,
  feb: 2,
  march: 3,
  mar: 3,
  april: 4,
  apr: 4,
  may: 5,
  june: 6,
  jun: 6,
  july: 7,
  jul: 7,
  august: 8,
  aug: 8,
  september: 9,
  sep: 9,
  sept: 9,
  october: 10,
  oct: 10,
  november: 11,
  nov: 11,
  december: 12,
  dec: 12,
};

export function announcementUrl(base: string, courseId: string): string {
  const url = new URL(endpoint, base);
  url.search = new URLSearchParams({
    method: 'search',
    context: 'mybb',
    course_id: courseId,
    viewChoice: '2',
  }).toString();
  return url.href;
}

export function isCourseAnnouncementUrl(url: string, base: string, courseId: string): boolean {
  const u = new URL(url, base);
  if (u.origin !== new URL(base).origin || u.pathname !== endpoint || u.username || u.password) {
    return false;
  }
  return Object.entries({ method: 'search', course_id: courseId, viewChoice: '2' }).every(
    ([k, v]) => u.searchParams.getAll(k).length === 1 && u.searchParams.get(k) === v,
  );
}

// Blackboard's English CUHKSZ UI uses CST for China Standard Time, not US Central Time.
export function announcementDate(raw: string): string | null {
  const value = clean(raw.replace(postedLabel, ''));
  const english = value.match(
    /(?:^|,\s*)([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)\s*(CST|GMT\+0?8(?::00)?|UTC\+0?8(?::00)?)$/i,
  );
  const chinese = value.match(
    /^(\d{4})年(\d{1,2})月(\d{1,2})日\s*(?:星期[一二三四五六日天]\s*)?(上午|下午)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:CST|中国标准时间)?$/,
  );
  if (!english && !chinese) {
    return null;
  }

  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  let second: number;

  if (english) {
    month = ENGLISH_MONTHS[english[1].toLowerCase()] ?? 0;
    day = +english[2];
    year = +english[3];
    hour = +english[4];
    minute = +english[5];
    second = +(english[6] || '0');
    if (hour < 1 || hour > 12) {
      return null;
    }
    hour = (hour % 12) + (english[7].toUpperCase() === 'PM' ? 12 : 0);
  } else {
    year = +chinese![1];
    month = +chinese![2];
    day = +chinese![3];
    hour = +chinese![5];
    minute = +chinese![6];
    second = +(chinese![7] || '0');
    if (chinese![4]) {
      if (hour < 1 || hour > 12) {
        return null;
      }
      hour = (hour % 12) + (chinese![4] === '下午' ? 12 : 0);
    }
  }

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > new Date(Date.UTC(year, month, 0)).getUTCDate() ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }

  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${year}-${pad(month)}-${pad(day)}T${pad(hour)}:${pad(minute)}:${pad(second)}+08:00`;
}

export function parseAnnouncements(html: string, url: string, courseId: string) {
  const $ = load(html);
  const list = $('#announcementList');
  const announcements: Announcement[] = [];
  const warnings: string[] = [];
  let complete = true;

  if (list.length !== 1) {
    return {
      announcements,
      next: [] as string[],
      recognized: false,
      complete: false,
      warnings: ['无法识别课程公告列表。'],
    };
  }

  const baseOrigin = new URL(url).origin;

  list.children('li').each((_, element) => {
    const item = $(element);
    const sourceId = item.attr('id') || '';
    const title = clean(item.children('h3.item').text());
    const details = item.children('.details').clone();
    if (!/^_\d+_\d+$/.test(sourceId) || !title || !details.length) {
      complete = false;
      warnings.push('有公告条目缺少 ID、标题或正文容器，未能完整解析。');
      return;
    }

    const dateNode = details.children('p').first();
    const postedAtRaw = postedLabel.test(clean(dateNode.text()))
      ? clean(dateNode.text()).replace(postedLabel, '').trim()
      : '';
    if (postedAtRaw) {
      dateNode.remove();
    }
    const postedAt = announcementDate(postedAtRaw);
    if (!postedAt) {
      warnings.push(`公告 ${sourceId} 的时间格式未识别；保留原文，排序时放在末尾。`);
    }

    let author: string | null = null;
    item.find('.announcementInfo > p').each((_, p) => {
      const line = $(p).clone();
      const label = clean(line.children('span').first().text());
      if (/^(?:Posted by|发布者|发布人)\s*[:：]$/i.test(label)) {
        line.children('span').first().remove();
        author = clean(line.text()) || null;
      }
    });

    // Remove controls before extracting text or links. Course-linked content outside vtbegenerated is retained.
    details.find('script,style,form,input,button,.contextMenuContainer').remove();
    const links = new Map<string, AnnouncementLink>();
    details
      .find('a[href],img[src],video[src],audio[src],source[src],iframe[src]')
      .each((_, node) => {
        const href = urlOf($(node).attr('href') || $(node).attr('src'), url);
        if (!href) {
          return;
        }
        const target = new URL(href);
        if (target.username || target.password) {
          return;
        }
        const sameSite = target.origin === baseOrigin;
        const kind: AnnouncementLink['kind'] =
          isFile(href) && sameSite
            ? 'attachment'
            : node.name === 'img'
              ? 'image'
              : !sameSite
                ? 'external'
                : /\/content\//.test(target.pathname)
                  ? 'course_content'
                  : 'link';
        const name =
          clean($(node).text()) ||
          $(node).attr('alt') ||
          target.pathname.split('/').pop() ||
          '链接';
        if (!links.has(href)) {
          links.set(href, { name, url: href, kind });
        }
      });

    const source = new URL(url);
    source.hash = sourceId;
    announcements.push({
      id: `${courseId}:${sourceId}`,
      courseId,
      title,
      author,
      postedAt,
      postedAtRaw,
      body: pageText(details.html() || '', url),
      links: [...links.values()],
      url: source.href,
    });
  });

  const next = new Set<string>();
  $('a[href]').each((_, node) => {
    // Links inside teacher-written bodies never drive pagination.
    const a = $(node);
    if (a.closest('#announcementList').length) {
      return;
    }
    if (a.attr('aria-disabled') === 'true' || a.hasClass('disabled')) {
      return;
    }
    const label = clean(a.attr('title') || a.attr('aria-label') || a.text());
    if (
      !a.attr('rel')?.split(/\s+/).includes('next') &&
      !/^(?:Next(?: Page)?|Show All|下一页|下一頁|全部显示|全部顯示)$/i.test(label)
    ) {
      return;
    }
    const href = urlOf(a.attr('href'), url);
    if (href && isCourseAnnouncementUrl(href, url, courseId)) {
      const u = new URL(href);
      u.hash = '';
      next.add(u.href);
    } else {
      complete = false;
      warnings.push('发现无法安全跟随的公告分页入口，结果可能不完整。');
    }
  });

  return {
    announcements,
    next: [...next],
    recognized: true,
    complete,
    warnings,
  };
}
