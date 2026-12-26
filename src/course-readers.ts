import { load } from 'cheerio';
import { Blackboard, cachedCatalog, looksLikeLogin } from './blackboard.js';
import { getCachedOrLiveCourses, resolveCourse } from './api.js';
import { parseAssignment, parseCourseEntries } from './course-parser.js';
import { assignmentContentId, assignmentRef, assignmentUrl, nativeId } from './native.js';
import { decodeDwr } from './dwr.js';
import { forEachConcurrent } from './concurrency.js';
import { createAttachmentRef } from './remote-files.js';
import type { EnrichedCourse } from './parse.js';
import { LoginRequired, type Course } from './types.js';
import { errorMessage } from './errors.js';

export async function listCourseEntries(courseId: string) {
  if (!courseId) {
    throw new Error('需要 course_id。');
  }
  const b = await Blackboard.open();
  try {
    const course = await resolveCourse(b, courseId);
    const html = await b.html(course.url);
    return {
      course,
      ...parseCourseEntries(html, course),
      sourceUrl: course.url,
      fetchedAt: new Date().toISOString(),
    };
  } finally {
    await b.close();
  }
}

export async function getAssignment(courseId: string, assignmentId: string) {
  if (!courseId || !assignmentId) {
    throw new Error('需要 course_id 和 assignment_id。');
  }
  const b = await Blackboard.open();
  try {
    const course = await resolveCourse(b, courseId);
    const contentId = assignmentContentId(assignmentId, course.id);
    const url = assignmentUrl(b.baseUrl, course.id, contentId);
    const html = await b.assignmentHtml(url, course.id, contentId);
    const parsed = parseAssignment(html, url, course.id);
    const catalog = await cachedCatalog(course.id);

    const links = await Promise.all(
      parsed.links.map(async link => {
        // Only advertise a downloader ID already known to Content. No extra catalog or inferred file identity.
        const matches =
          catalog?.resources.filter(
            r =>
              r.kind === 'file' &&
              r.parentId === parsed.id &&
              (r.downloadUrl || r.url) === link.url,
          ) || [];
        const attachmentRef =
          link.type === 'file'
            ? await createAttachmentRef(link.url, b.baseUrl, {
                courseId: course.id,
                fileName: link.name,
              })
            : null;
        return {
          ...link,
          resourceId: matches.length === 1 ? matches[0].id : null,
          ...(attachmentRef ? { attachmentRef } : {}),
        };
      }),
    );

    const submissionFiles = await Promise.all(
      parsed.submission.files.map(async file => {
        const attachmentRef = await createAttachmentRef(file.url, b.baseUrl, {
          courseId: course.id,
          fileName: file.name,
        });
        return attachmentRef ? { ...file, attachmentRef } : file;
      }),
    );

    const { complete, warnings, ...assignment } = parsed;
    return {
      course,
      assignment: {
        ...assignment,
        links,
        submission: {
          ...assignment.submission,
          files: submissionFiles,
        },
      },
      sourceUrl: url,
      fetchedAt: new Date().toISOString(),
      complete,
      warnings,
      note: '附件的 resourceId 来自已有 Content 缓存；直挂附件均提供安全只读 attachmentRef 可直接按需读取内容。链接和提交文件不自动落盘下载。',
    };
  } finally {
    await b.close();
  }
}

function originalPk(value: unknown, courseId: string): string | null {
  if (typeof value === 'string' && nativeId.test(value)) {
    return value;
  }
  // Original's DWR serializer drops the PK wrapper; retain the course's database suffix.
  const suffix = courseId.match(/^_\d+_(\d+)$/)?.[1];
  return suffix && typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? `_${value}_${suffix}`
    : null;
}

export function parseTodo(data: any, course: Course, baseUrl: string) {
  const items: any[] = [];
  const warnings: string[] = [];
  if (!data || data.errorMessage || !Array.isArray(data.notifications)) {
    return {
      items,
      complete: false,
      warnings: ['To Do 接口未返回可识别的完整列表。'],
    };
  }

  for (const n of data.notifications) {
    if (!n || typeof n !== 'object') {
      warnings.push('To Do 条目格式未识别。');
      continue;
    }
    if (n.recipientType !== 'RECEIVER') {
      warnings.push('To Do 返回了未支持的接收者类型，未将其解释为学生待办。');
      continue;
    }
    if (originalPk(n.courseId, course.id) !== course.id) {
      warnings.push('To Do 条目的课程 ID 不匹配，已跳过。');
      continue;
    }
    if (
      typeof n.title !== 'string' ||
      typeof n.sourceId !== 'string' ||
      typeof n.sourceType !== 'string' ||
      !['DUE', 'OVERDUE'].includes(n.eventType)
    ) {
      warnings.push('To Do 条目缺少必要字段或事件类型未识别。');
      continue;
    }

    const contentId = originalPk(n.courseContentId, course.id);
    const objectRef =
      contentId && n.sourceType === 'AS'
        ? assignmentRef(assignmentUrl(baseUrl, course.id, contentId), baseUrl, course.id)
        : null;
    if (n.dataPending) {
      warnings.push(`条目 ${n.sourceId} 的服务端数据仍在准备中。`);
    }
    if (n.sourceType === 'AS' && !objectRef) {
      warnings.push(`作业 ${n.sourceId} 缺少内容 ID，无法提供详情引用。`);
    }

    const date = (field: string): string | null => {
      if (n[field] == null) {
        return null;
      }
      if (n[field] instanceof Date && !Number.isNaN(n[field].valueOf())) {
        return n[field].toISOString();
      }
      warnings.push(`条目 ${n.sourceId} 的 ${field} 格式未识别。`);
      return null;
    };

    const notificationIds = Array.isArray(n.notificationIds)
      ? n.notificationIds.filter(
          (v: unknown): v is string | number => typeof v === 'string' || typeof v === 'number',
        )
      : [];

    items.push({
      id: `${course.id}:${n.sourceId}:${n.eventType}`,
      courseId: course.id,
      contentId,
      title: n.title,
      type: 'todo_event',
      sourceId: n.sourceId,
      sourceType: n.sourceType,
      eventType: n.eventType,
      notificationIds,
      group: n.eventType === 'OVERDUE' ? 'overdue' : 'due',
      dueAt: date('dueDate'),
      startAt: date('startDate'),
      endAt: date('endDate'),
      seen: typeof n.seen === 'boolean' ? n.seen : null,
      sourceUrl: course.url,
      objectRef,
    });
  }

  return { items, complete: warnings.length === 0, warnings };
}

async function readTodo(b: Blackboard, course: Course) {
  const html = await b.html(course.url);
  const $ = load(html);
  if (!$('#todoModule').length) {
    throw new Error('课程首页未发现原生 To Do 模块；不能据此判断没有待办。');
  }
  const baseOrigin = new URL(b.baseUrl).origin;
  const scripts = $('script[src]')
    .toArray()
    .map(el => new URL($(el).attr('src')!, course.url));
  const engine = scripts.find(
    u => u.origin === baseOrigin && u.pathname === '/javascript/dwr/engine.js',
  );
  if (!engine) {
    throw new Error('未找到 To Do 所需的原生动态接口。');
  }

  const response = await b.http.get(engine.href, { maxRedirects: 0, timeout: 20_000 });
  let script: string;
  try {
    script = await response.text();
    if (response.status() === 401 || looksLikeLogin(script, response.url(), b.baseUrl)) {
      throw new LoginRequired();
    }
    if (!response.ok()) {
      throw new Error(`To Do 会话初始化失败（HTTP ${response.status()}）。`);
    }
  } finally {
    await response.dispose();
  }

  const token = script.match(/_origScriptSessionId\s*=\s*['"]([a-zA-Z0-9_-]+)['"]/)?.[1];
  if (!token) {
    throw new Error('未识别 To Do 动态会话。');
  }

  const endpoint = new URL(
    '/webapps/blackboard/dwr_open/call/plaincall/NautilusViewService.getViewInfo.dwr',
    b.baseUrl,
  );
  const session = b.http.jar
    .matchingCookies(endpoint)
    .find(c => c.name === 'JSESSIONID')?.value;
  if (!session || /[\r\n]/.test(session)) {
    throw new Error('缺少 To Do 所需的课程会话。');
  }

  const events = ['AS', 'GB', 'SU', 'TE'].flatMap(s => [`${s}::DUE`, `${s}::OVERDUE`]);
  const page = new URL(course.url);
  const body =
    [
      'callCount=1',
      `page=${encodeURIComponent(page.pathname + page.search)}`,
      `httpSessionId=${session}`,
      `scriptSessionId=${token}${Math.floor(Math.random() * 1000)}`,
      'c0-scriptName=NautilusViewService',
      'c0-methodName=getViewInfo',
      'c0-id=0',
      `c0-param0=string:${course.id}`,
      'c0-param1=null:null',
      ...events.map((e, i) => `c0-e${i}=string:${encodeURIComponent(e)}`),
      `c0-param2=Array:[${events.map((_, i) => `reference:c0-e${i}`).join(',')}]`,
      `c0-param3=string:${encodeURIComponent(course.url)}`,
      'c0-param4=boolean:false',
      'batchId=0',
    ].join('\n') + '\n';

  // The native getViewInfo RPC is read-only, despite DWR's POST transport.
  const res = await b.http.postDwr(endpoint.href, body, {
    referer: course.url,
    timeout: 20_000,
    maxRedirects: 0,
  });
  try {
    const text = await res.text();
    if (res.status() === 401 || looksLikeLogin(text, res.url(), b.baseUrl)) {
      throw new LoginRequired();
    }
    if (!res.ok()) {
      throw new Error(`To Do 请求失败（HTTP ${res.status()}）。`);
    }
    if (/java\.lang\.SecurityException/.test(text)) {
      throw new LoginRequired();
    }
    return parseTodo(decodeDwr(text), course, b.baseUrl);
  } finally {
    await res.dispose();
  }
}

function dueTimestampOrInfinity(dueAt: string | null | undefined): number {
  if (!dueAt) {
    return Number.POSITIVE_INFINITY;
  }
  const ms = Date.parse(dueAt);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

export interface ListTodoOptions {
  onlyAvailable?: boolean;
}

export async function listTodo(
  courseId?: string,
  offset = 0,
  limit = 100,
  options: ListTodoOptions = {},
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

  const b = await Blackboard.open();
  try {
    let courses: Course[] = courseId
      ? [await resolveCourse(b, courseId)]
      : (await getCachedOrLiveCourses(b)).courses;
    if (!courseId && options.onlyAvailable) {
      courses = courses.filter(c => (c as EnrichedCourse).available !== false);
    }

    const results: any[] = new Array(courses.length);
    await forEachConcurrent(courses, 4, async (course, index) => {
      try {
        const todo = await b.withSession(() => readTodo(b, course));
        results[index] = {
          course,
          ...todo,
          sourceUrl: course.url,
          fetchedAt: new Date().toISOString(),
        };
      } catch (e) {
        if (e instanceof LoginRequired) {
          throw e;
        }
        results[index] = {
          course,
          items: [],
          complete: false,
          warnings: [errorMessage(e)],
          sourceUrl: course.url,
          fetchedAt: new Date().toISOString(),
        };
      }
    });

    const sortedItems = results
      .flatMap(r => r.items)
      .sort((a, b) => {
        const da = dueTimestampOrInfinity(a.dueAt);
        const db = dueTimestampOrInfinity(b.dueAt);
        if (da !== db) {
          return da - db;
        }
        return String(a.id).localeCompare(String(b.id));
      });

    const total = sortedItems.length;
    const pagedItems = sortedItems.slice(offset, offset + limit);
    const nextOffset = offset + limit < total ? offset + limit : null;

    return {
      fetchedAt: new Date().toISOString(),
      complete: results.every(r => r.complete),
      total,
      offset,
      limit,
      nextOffset,
      courses: results.map(({ items, ...r }) => ({
        ...r,
        count: items.length,
        status: r.complete ? 'complete' : items.length ? 'partial' : 'failed',
      })),
      items: pagedItems,
      note: '原生 To Do 的 DUE/OVERDUE 事件视图；不是所有作业清单。seen 仅表示通知是否已读，不表示作业完成。时间为系统字段，ISO 时间中的 Z 表示 UTC。',
    };
  } finally {
    await b.close();
  }
}
