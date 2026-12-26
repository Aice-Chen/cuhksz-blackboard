import { Blackboard, looksLikeLogin } from './blackboard.js';
import { getCachedOrLiveCourses, resolveCourse } from './api.js';
import { LoginRequired, type Course } from './types.js';

export const DEFAULT_CALENDAR_PAST_DAYS = 7;
export const DEFAULT_CALENDAR_FUTURE_DAYS = 60;
export const MAX_CALENDAR_SPAN_DAYS = 366;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface CalendarQueryOptions {
  start?: string | number | Date;
  end?: string | number | Date;
  courseId?: string;
  offset?: number;
  limit?: number;
}

export interface CalendarEventItem {
  id: string;
  itemSourceId: string | null;
  itemSourceType: string | null;
  calendarId: string | null;
  calendarName: string | null;
  courseId: string | null;
  title: string;
  startDate: string | null;
  endDate: string | null;
  allDay?: boolean;
  eventType: string | null;
  location: string | null;
  description?: string;
}

function parseTimestampMs(input: string | number | Date | undefined, fallbackMs: number): number {
  if (input === undefined) {
    return fallbackMs;
  }
  if (input instanceof Date) {
    const ms = input.valueOf();
    if (Number.isNaN(ms)) {
      throw new Error('无效的日历日期参数。');
    }
    return ms;
  }
  if (typeof input === 'number') {
    if (!Number.isFinite(input)) {
      throw new Error('无效的日历时间戳参数。');
    }
    return Math.trunc(input);
  }
  if (typeof input === 'string' && input.trim()) {
    const trimmed = input.trim();
    if (/^-?\d+$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10);
    }
    const ms = Date.parse(trimmed);
    if (!Number.isNaN(ms)) {
      return ms;
    }
  }
  throw new Error(`无法解析日历时间参数：${String(input)}`);
}

function normalizeEventIsoDate(value: unknown): string | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    if (/^-?\d{10,15}$/.test(trimmed)) {
      const num = Number.parseInt(trimmed, 10);
      return Number.isFinite(num) ? new Date(num < 1e11 ? num * 1000 : num).toISOString() : null;
    }
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
    return trimmed;
  }
  return null;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function eventMatchesCourse(
  rawEvent: {
    calendarId: string | null;
    calendarName: string | null;
    rawCourseId: string | null;
  },
  course: Course,
): boolean {
  if (rawEvent.rawCourseId === course.id || rawEvent.calendarId === course.id) {
    return true;
  }
  const codePattern = new RegExp(`(?:^|\\b)${escapeRegExp(course.code)}(?:\\b|\\d)`, 'i');
  if (rawEvent.calendarId && codePattern.test(rawEvent.calendarId)) {
    return true;
  }
  if (rawEvent.calendarName) {
    if (rawEvent.calendarName.includes(course.id) || codePattern.test(rawEvent.calendarName)) {
      return true;
    }
  }
  return false;
}

function resolveKnownCourseId(
  rawEvent: {
    calendarId: string | null;
    calendarName: string | null;
    rawCourseId: string | null;
  },
  knownCourses: readonly Course[],
): string | null {
  if (rawEvent.rawCourseId && /^_\d+_\d+$/.test(rawEvent.rawCourseId)) {
    return rawEvent.rawCourseId;
  }
  if (rawEvent.calendarId && /^_\d+_\d+$/.test(rawEvent.calendarId)) {
    return rawEvent.calendarId;
  }
  const matched = knownCourses.filter(course => eventMatchesCourse(rawEvent, course));
  return matched.length === 1 ? matched[0].id : null;
}

export function calendarEventsUrl(baseUrl: string, startMs: number, endMs: number): string {
  const url = new URL('/webapps/calendar/calendarData/selectedCalendarEvents', baseUrl);
  url.search = new URLSearchParams({
    start: String(startMs),
    end: String(endMs),
    course_id: '',
    mode: 'personal',
  }).toString();
  return url.href;
}

export function parseCalendarPayload(
  payload: unknown,
  knownCourses: readonly Course[] = [],
): { events: CalendarEventItem[]; warnings: string[] } {
  const warnings: string[] = [];
  const rawList: unknown[] | null = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object' && Array.isArray((payload as any).events)
      ? (payload as any).events
      : payload && typeof payload === 'object' && Array.isArray((payload as any).items)
        ? (payload as any).items
        : null;

  if (!rawList) {
    throw new Error('日历接口返回的数据结构未识别。');
  }

  const events: CalendarEventItem[] = [];
  for (let i = 0; i < rawList.length; i++) {
    const raw = rawList[i];
    if (!raw || typeof raw !== 'object') {
      warnings.push(`日历事件 #${i + 1} 格式无效，已跳过。`);
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const title = typeof obj.title === 'string' ? obj.title.trim() : '';
    const itemSourceId =
      obj.itemSourceId !== undefined && obj.itemSourceId !== null && String(obj.itemSourceId).trim()
        ? String(obj.itemSourceId).trim()
        : null;
    const itemSourceType =
      obj.itemSourceType !== undefined &&
      obj.itemSourceType !== null &&
      String(obj.itemSourceType).trim()
        ? String(obj.itemSourceType).trim()
        : null;
    const calendarId =
      obj.calendarId !== undefined && obj.calendarId !== null && String(obj.calendarId).trim()
        ? String(obj.calendarId).trim()
        : null;
    const calendarName =
      obj.calendarName !== undefined &&
      obj.calendarName !== null &&
      String(obj.calendarName).trim()
        ? String(obj.calendarName).trim()
        : null;
    const rawCourseId =
      typeof obj.courseId === 'string' && obj.courseId.trim() ? obj.courseId.trim() : null;

    const startDate = normalizeEventIsoDate(obj.startDate ?? obj.start);
    const endDate = normalizeEventIsoDate(obj.endDate ?? obj.end);
    const eventType =
      obj.eventType !== undefined && obj.eventType !== null && String(obj.eventType).trim()
        ? String(obj.eventType).trim()
        : itemSourceType;
    const location =
      obj.location !== undefined && obj.location !== null && String(obj.location).trim()
        ? String(obj.location).trim()
        : null;
    const description =
      typeof obj.description === 'string' && obj.description.trim()
        ? obj.description.trim()
        : typeof obj.eventDescription === 'string' && obj.eventDescription.trim()
          ? obj.eventDescription.trim()
          : undefined;

    const resolvedCourseId = resolveKnownCourseId(
      { calendarId, calendarName, rawCourseId },
      knownCourses,
    );

    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim()
        : typeof obj.id === 'number'
          ? String(obj.id)
          : `${calendarId || 'personal'}:${itemSourceId || i}:${startDate || ''}`;

    events.push({
      id,
      itemSourceId,
      itemSourceType,
      calendarId,
      calendarName,
      courseId: resolvedCourseId,
      title,
      startDate,
      endDate,
      ...(typeof obj.allDay === 'boolean' ? { allDay: obj.allDay } : {}),
      eventType,
      location,
      ...(description ? { description } : {}),
    });
  }

  return { events, warnings };
}

function eventSortTime(iso: string | null): number {
  if (!iso) {
    return Number.POSITIVE_INFINITY;
  }
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? Number.POSITIVE_INFINITY : ms;
}

export async function listCalendar(options: CalendarQueryOptions = {}) {
  const nowMs = Date.now();
  const startMs = parseTimestampMs(
    options.start,
    nowMs - DEFAULT_CALENDAR_PAST_DAYS * DAY_MS,
  );
  const endMs = parseTimestampMs(
    options.end,
    nowMs + DEFAULT_CALENDAR_FUTURE_DAYS * DAY_MS,
  );

  if (endMs < startMs) {
    throw new Error('日历结束时间（end）不能早于开始时间（start）。');
  }
  if (endMs - startMs > MAX_CALENDAR_SPAN_DAYS * DAY_MS) {
    throw new Error(`日历查询时间跨度不能超过 ${MAX_CALENDAR_SPAN_DAYS} 天。`);
  }

  const offset = options.offset ?? 0;
  const limit = options.limit ?? 100;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500
  ) {
    throw new Error('offset 必须非负；limit 必须为 1 至 500 的整数。');
  }

  const client = await Blackboard.open();
  try {
    const targetCourse = options.courseId
      ? await resolveCourse(client, options.courseId)
      : null;
    const knownCourses = targetCourse
      ? [targetCourse]
      : (await getCachedOrLiveCourses(client)).courses;
    const requestUrl = calendarEventsUrl(client.baseUrl, startMs, endMs);

    const payload = await client.withSession(async () => {
      const res = await client.http.get(requestUrl, {
        timeout: 25_000,
        headers: { accept: 'application/json' },
      });
      try {
        const text = await res.text();
        if (res.status() === 401 || looksLikeLogin(text, res.url(), client.baseUrl)) {
          throw new LoginRequired();
        }
        if (!res.ok()) {
          throw new Error(`读取日历失败（HTTP ${res.status()}）`);
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(text);
        } catch {
          throw new Error('日历接口未返回有效 JSON 数据。');
        }
        client.markValid();
        return parsedJson;
      } finally {
        await res.dispose();
      }
    });

    const { events: allParsed, warnings } = parseCalendarPayload(payload, knownCourses);

    const filtered = targetCourse
      ? allParsed.filter(ev =>
          eventMatchesCourse(
            {
              calendarId: ev.calendarId,
              calendarName: ev.calendarName,
              rawCourseId: ev.courseId,
            },
            targetCourse,
          ),
        )
      : allParsed;

    filtered.sort((a, b) => {
      const sa = eventSortTime(a.startDate);
      const sb = eventSortTime(b.startDate);
      if (sa !== sb) {
        return sa - sb;
      }
      const ea = eventSortTime(a.endDate);
      const eb = eventSortTime(b.endDate);
      if (ea !== eb) {
        return ea - eb;
      }
      return a.id.localeCompare(b.id);
    });

    const total = filtered.length;
    const pagedEvents = filtered.slice(offset, offset + limit);
    const nextOffset = offset + limit < total ? offset + limit : null;

    return {
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      course: targetCourse,
      total,
      offset,
      limit,
      nextOffset,
      events: pagedEvents,
      sourceUrl: requestUrl,
      fetchedAt: new Date().toISOString(),
      complete: warnings.length === 0,
      warnings,
    };
  } finally {
    await client.close();
  }
}
