import { Blackboard } from './blackboard.js';
import { getCachedOrLiveCourses, resolveCourse } from './api.js';
import { announcementUrl, parseAnnouncements } from './announcement-parser.js';
import { forEachConcurrent } from './concurrency.js';
import { createAttachmentRef } from './remote-files.js';
import type { EnrichedCourse } from './parse.js';
import { LoginRequired, type Announcement, type AnnouncementLink, type Course } from './types.js';

export interface EnrichedAnnouncementLink extends AnnouncementLink {
  attachmentRef?: string;
}

export interface EnrichedAnnouncement extends Omit<Announcement, 'links'> {
  links: EnrichedAnnouncementLink[];
}

export interface ReadAnnouncementsOptions {
  targetId?: string;
}

async function attachAnnouncementRefs(
  announcement: Announcement,
  baseUrl: string,
): Promise<EnrichedAnnouncement> {
  const links: EnrichedAnnouncementLink[] = await Promise.all(
    announcement.links.map(async link => {
      if (link.kind !== 'attachment') {
        return link;
      }
      const attachmentRef = await createAttachmentRef(link.url, baseUrl, {
        courseId: announcement.courseId,
        fileName: link.name,
      });
      return attachmentRef ? { ...link, attachmentRef } : link;
    }),
  );
  return { ...announcement, links };
}

export async function readCourseAnnouncements(
  client: Blackboard,
  course: Course,
  options: ReadAnnouncementsOptions = {},
) {
  const queue = [announcementUrl(client.baseUrl, course.id)];
  const seen = new Set<string>();
  const items = new Map<string, Announcement>();
  const warnings: string[] = [];
  let complete = true;
  let stoppedEarly = false;

  for (let page = 0; queue.length && page < 50; page++) {
    const url = queue.shift()!;
    const canonical = new URL(url);
    canonical.hash = '';
    canonical.searchParams.sort();
    if (seen.has(canonical.href)) {
      complete = false;
      warnings.push('公告分页重复，已停止重复读取。');
      continue;
    }
    seen.add(canonical.href);

    try {
      const html = await client.announcementHtml(url, course.id);
      const parsed = parseAnnouncements(html, url, course.id);
      complete = complete && parsed.complete;
      warnings.push(...parsed.warnings);
      if (!parsed.recognized) {
        complete = false;
        break;
      }
      for (const item of parsed.announcements) {
        if (!items.has(item.id)) {
          items.set(item.id, item);
        }
      }
      if (options.targetId && items.has(options.targetId)) {
        stoppedEarly = true;
        break;
      }
      queue.push(...parsed.next);
    } catch (error) {
      if (error instanceof LoginRequired) {
        throw error;
      }
      const message = (error as Error).message;
      // Do not expose raw HTTP call logs/headers in tool responses.
      warnings.push(
        /^(读取资源失败|公告页面跳转|只允许读取)/.test(message)
          ? message
          : '读取公告页面失败，请检查网络后重试。',
      );
      complete = false;
      break;
    }
  }

  if (queue.length && !stoppedEarly) {
    complete = false;
    warnings.push('公告超过 50 页，结果不完整。');
  }

  return {
    course,
    announcements: [...items.values()],
    complete,
    warnings: [...new Set(warnings)],
  };
}

export interface ListAnnouncementsOptions {
  onlyAvailable?: boolean;
}

export function inferCourseIdFromAnnouncementId(announcementId: string): string | undefined {
  return announcementId.trim().match(/^(_\d+_\d+):_\d+_\d+$/)?.[1];
}

export async function listAnnouncements(
  courseId?: string,
  offset = 0,
  limit = 50,
  options: ListAnnouncementsOptions = {},
) {
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 200
  ) {
    throw new Error('offset 必须非负；limit 必须为 1 至 200 的整数。');
  }
  const client = await Blackboard.open();
  try {
    let courses: Course[] = courseId
      ? [await resolveCourse(client, courseId)]
      : (await getCachedOrLiveCourses(client)).courses;
    if (!courseId && options.onlyAvailable) {
      courses = courses.filter(c => (c as EnrichedCourse).available !== false);
    }

    const results: Awaited<ReturnType<typeof readCourseAnnouncements>>[] = new Array(
      courses.length,
    );
    await forEachConcurrent(courses, 4, async (course, index) => {
      // LoginRequired propagates upward directly instead of being swallowed into per-course warnings.
      results[index] = await readCourseAnnouncements(client, course);
    });

    const all = results
      .flatMap(r => r.announcements)
      .sort(
        (a, b) =>
          (b.postedAt ? Date.parse(b.postedAt) : -Infinity) -
            (a.postedAt ? Date.parse(a.postedAt) : -Infinity) || a.id.localeCompare(b.id),
      );

    const pageSlice = all.slice(offset, offset + limit);
    const summaries = await Promise.all(
      pageSlice.map(async item => {
        const enriched = await attachAnnouncementRefs(item, client.baseUrl);
        const { body, links, ...rest } = enriched;
        const attachments = links.filter(l => l.kind === 'attachment');
        return {
          ...rest,
          excerpt: body.slice(0, 300),
          attachmentCount: attachments.length,
          linkCount: links.length,
          ...(attachments.length > 0 ? { attachments } : {}),
        };
      }),
    );

    return {
      scannedAt: new Date().toISOString(),
      complete: results.every(r => r.complete),
      total: all.length,
      courses: results.map(r => ({
        course: r.course,
        count: r.announcements.length,
        status: r.complete ? 'complete' : r.announcements.length ? 'partial' : 'failed',
        warnings: r.warnings,
      })),
      announcements: summaries,
      nextOffset: offset + limit < all.length ? offset + limit : null,
    };
  } finally {
    await client.close();
  }
}

export async function getAnnouncement(courseId: string | undefined, announcementId: string) {
  if (!announcementId?.trim()) {
    throw new Error('需要公告列表返回的 announcement_id。');
  }
  const effectiveCourseId =
    courseId?.trim() || inferCourseIdFromAnnouncementId(announcementId);
  if (!effectiveCourseId) {
    throw new Error(
      '需要 course_id 和公告列表返回的 announcement_id（或直接传入 "_课程ID_:_公告ID_" 格式的完整 announcement_id）。',
    );
  }
  const client = await Blackboard.open();
  try {
    const course = await resolveCourse(client, effectiveCourseId);
    const id = announcementId.startsWith(course.id + ':')
      ? announcementId
      : /^_\d+_\d+$/.test(announcementId)
        ? `${course.id}:${announcementId}`
        : '';
    if (!id) {
      throw new Error('公告 ID 与课程不匹配，请使用列表返回的 ID。');
    }

    const result = await readCourseAnnouncements(client, course, { targetId: id });
    const found = result.announcements.find(a => a.id === id);
    if (!found) {
      throw new Error(
        result.complete
          ? '未找到该公告；公告可能已删除或不再可见，请刷新列表。'
          : '公告读取不完整，暂时无法确认该公告是否存在。' + result.warnings.join(' '),
      );
    }

    const announcement = await attachAnnouncementRefs(found, client.baseUrl);
    return {
      course,
      announcement,
      scannedAt: new Date().toISOString(),
      complete: result.complete,
      warnings: result.warnings,
    };
  } finally {
    await client.close();
  }
}
