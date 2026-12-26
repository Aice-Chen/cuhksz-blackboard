import { load } from 'cheerio';
import { Blackboard, cachedCatalog, looksLikeLogin } from './blackboard.js';
import { resolveCourse } from './api.js';
import { announcementDate } from './announcement-parser.js';
import { pageText, urlOf } from './parse.js';
import {
  assignmentRef,
  assignmentUrl,
  nativeId,
  type AssignmentObjectRef,
  type ContentResourceObjectRef,
} from './native.js';
import { LoginRequired, type Catalog, type Course } from './types.js';

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

export type GradeStatus =
  | 'Graded'
  | 'Submitted'
  | 'Upcoming'
  | 'Needs Grading'
  | 'In Progress'
  | 'Calculated'
  | string;

export interface RestGradebookColumn {
  id: string;
  name?: string;
  contentId: string | null;
  pointsPossible: number | null;
  dueAt: string | null;
}

export interface GradeItem {
  id: string;
  gradebookColumnId: string | null;
  courseId: string;
  contentId: string | null;
  title: string;
  category: string | null;
  dueAt: string | null;
  dueAtRaw: string | null;
  status: GradeStatus | null;
  score: number | null;
  scoreText: string | null;
  pointsPossible: number | null;
  gradedAt: string | null;
  gradedAtRaw: string | null;
  feedback: string | null;
  objectRef: AssignmentObjectRef | ContentResourceObjectRef | null;
}

export interface ParseGradesOptions {
  restColumns?: ReadonlyMap<string, RestGradebookColumn>;
  catalog?: Catalog;
}

export function myGradesUrl(baseUrl: string, courseId: string): string {
  const url = new URL('/webapps/bb-mygrades-BBLEARN/myGrades', baseUrl);
  url.search = new URLSearchParams({
    course_id: courseId,
    stream_name: 'mygrades',
    is_stream: 'false',
  }).toString();
  return url.href;
}

function parseFlexibleBbTimestamp(raw: string | null): string | null {
  if (!raw) {
    return null;
  }
  const cleaned = clean(raw);
  if (!cleaned) {
    return null;
  }
  const cst = announcementDate(cleaned) || announcementDate(`${cleaned} CST`);
  if (cst) {
    return cst;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(cleaned)) {
    const parsed = Date.parse(cleaned);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return null;
}

function extractNativeIdFromAttr(raw?: string | null, courseId?: string): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (nativeId.test(trimmed)) {
    return trimmed;
  }
  const match = trimmed.match(/(_\d+_\d+)/);
  if (match && nativeId.test(match[1])) {
    return match[1];
  }
  // Blackboard Original My Grades renders unlinked Upcoming / calculated row IDs as bare digits (e.g. id="114955");
  // restore the native PK wrapper using the course's database suffix (matching course-readers.ts originalPk()).
  if (courseId && /^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    const suffix = courseId.match(/^_\d+_(\d+)$/)?.[1];
    if (suffix && Number.isSafeInteger(num) && num > 0) {
      return `_${num}_${suffix}`;
    }
  }
  return null;
}

function normalizeGradeStatus(
  rawActivityText: string,
  rowClasses: string,
  hasScore: boolean,
  hasNeedsGradingIcon: boolean,
  isCalculatedRow: boolean,
): GradeStatus | null {
  if (hasNeedsGradingIcon || /needs\s*grading|需要评分|待批改/i.test(rawActivityText)) {
    return 'Needs Grading';
  }
  if (/\bgraded\b|已评分|已批改/i.test(rawActivityText)) {
    return 'Graded';
  }
  if (/\bsubmitted\b|已提交/i.test(rawActivityText)) {
    return 'Submitted';
  }
  if (/\bupcoming\b|即将到来|未提交|待完成/i.test(rawActivityText)) {
    return 'Upcoming';
  }
  if (/in\s*progress|进行中/i.test(rawActivityText)) {
    return 'In Progress';
  }
  if (/\bcalculated\b|计算列/i.test(rawActivityText) || (isCalculatedRow && hasScore)) {
    return isCalculatedRow && !rawActivityText ? 'Calculated' : rawActivityText || 'Calculated';
  }
  if (/\bgraded_item_row\b/i.test(rowClasses) && hasScore) {
    return 'Graded';
  }
  if (/\bsubmitted_item_row\b/i.test(rowClasses)) {
    return 'Submitted';
  }
  if (/\bupcoming_item_row\b/i.test(rowClasses)) {
    return 'Upcoming';
  }
  if (rawActivityText) {
    return rawActivityText;
  }
  return hasScore ? 'Graded' : null;
}

function buildNativeObjectRef(
  courseId: string,
  contentId: string | null,
  baseUrl: string,
  hasAssignmentActionLink: boolean,
  category: string | null,
  catalog?: Catalog,
): AssignmentObjectRef | ContentResourceObjectRef | null {
  if (!contentId || !nativeId.test(contentId)) {
    return null;
  }

  const resourceId = `${courseId}:${contentId}`;
  const cachedResource = catalog?.resources.find(r => r.id === resourceId);
  if (cachedResource) {
    const cachedAssignRef = assignmentRef(cachedResource.url, baseUrl, courseId);
    if (cachedAssignRef) {
      return cachedAssignRef;
    }
    return {
      type: 'content_resource',
      id: resourceId,
      courseId,
      contentId,
      sourceUrl: cachedResource.url,
      readTool: 'get_resource',
    };
  }

  if (hasAssignmentActionLink || /^(?:Assignment|Assignments|作业)$/i.test(category || '')) {
    return assignmentRef(assignmentUrl(baseUrl, courseId, contentId), baseUrl, courseId);
  }

  return {
    type: 'content_resource',
    id: resourceId,
    courseId,
    contentId,
    sourceUrl: null,
    readTool: 'get_resource',
  };
}

export function parseGrades(
  html: string,
  course: Course,
  baseUrl: string,
  options: ParseGradesOptions = {},
): { items: GradeItem[]; recognized: boolean; complete: boolean; warnings: string[] } {
  const $ = load(html);
  const warnings: string[] = [];
  const items: GradeItem[] = [];

  const rows = $('.sortable_item_row');
  const containerPresent =
    rows.length > 0 ||
    $('#grades_wrapper').length > 0 ||
    $('.mygrades_container').length > 0 ||
    $('#streamDetailMainBody').length > 0 ||
    /No grades|暂无成绩|没有成绩/i.test($.root().text());

  if (!containerPresent) {
    return {
      items: [],
      recognized: false,
      complete: false,
      warnings: ['无法识别 My Grades 成绩页面结构。'],
    };
  }

  const pageUrl = myGradesUrl(baseUrl, course.id);

  rows.each((index, rowEl) => {
    const row = $(rowEl);
    const rowClasses = row.attr('class') || '';
    const isCalculatedRow = /\bcalculatedRow\b/i.test(rowClasses);

    // 1. Identify native gradebookColumnId (outcome_definition_id, matching list_todo sourceId)
    let columnId =
      extractNativeIdFromAttr(row.attr('id'), course.id) ||
      extractNativeIdFromAttr(row.attr('data-column-id'), course.id) ||
      extractNativeIdFromAttr(row.attr('data-row-id'), course.id);

    let htmlContentId: string | null = extractNativeIdFromAttr(
      row.attr('data-content-id'),
      course.id,
    );
    let hasAssignmentActionLink = false;

    row.find('[href], [onclick]').each((_, linkEl) => {
      const rawAttr = `${$(linkEl).attr('href') || ''} ${$(linkEl).attr('onclick') || ''}`;
      if (/\/webapps\/assignment\/uploadAssignment\b/i.test(rawAttr)) {
        hasAssignmentActionLink = true;
      }
      if (!columnId) {
        const outcomeDefMatch = rawAttr.match(/[?&]outcome_definition_id=(_\d+_\d+)\b/);
        if (outcomeDefMatch) {
          columnId = outcomeDefMatch[1];
        }
      }
      if (!htmlContentId) {
        const contentMatch = rawAttr.match(/[?&]content_id=(_\d+_\d+)\b/);
        if (contentMatch) {
          htmlContentId = contentMatch[1];
        }
      }
    });

    const restCol = columnId ? options.restColumns?.get(columnId) : undefined;
    // Strictly native contentId mapping only (REST column.contentId or native content_id query parameter)
    const contentId = restCol?.contentId ?? htmlContentId ?? null;

    // 2. Title, Category, Due Date from .cell.gradable
    const gradableCell = row.find('.cell.gradable').first();
    const rawCatText = clean(gradableCell.find('.itemCat').first().text()).replace(
      /^(?:Category|类别)\s*[:：]\s*/i,
      '',
    );
    const category = rawCatText || null;

    const duePrefixRegex =
      /^(?:Due(?:\s*Date)?|截止(?:时间|日期)?|到期(?:时间|日期)?)\s*[:：]\s*/i;
    let rawDueText = clean(gradableCell.find('.dueDate').first().text()).replace(
      duePrefixRegex,
      '',
    );
    if (!rawDueText) {
      const gradableActivityText = clean(gradableCell.find('.activityType').first().text());
      if (duePrefixRegex.test(gradableActivityText)) {
        rawDueText = gradableActivityText.replace(duePrefixRegex, '');
      }
    }
    const dueAtRaw = rawDueText || null;
    const dueAt = parseFlexibleBbTimestamp(dueAtRaw) ?? restCol?.dueAt ?? null;

    let title = '';
    const titleAnchor = gradableCell
      .find('a')
      .filter(
        (_, a) => !$(a).closest('.eval-links, .itemCat, .dueDate, .activityType').length,
      )
      .first();
    if (titleAnchor.length > 0) {
      title = clean(titleAnchor.text());
    }
    if (!title) {
      const gradableClone = (gradableCell.length ? gradableCell : row).clone();
      gradableClone
        .find(
          '.itemCat, .dueDate, .activityType, .lastActivityDate, .eval-links, .itemDescription, .cell.activity, .cell.grade, .feedback, .comment, script, style, button',
        )
        .remove();
      title = clean(gradableClone.text());
    }
    if (!title && restCol?.name) {
      title = clean(restCol.name);
    }
    if (!title) {
      warnings.push(`成绩行 #${index + 1} 缺少项目标题，已跳过。`);
      return;
    }

    // 3. Score & Points Possible from .cell.grade
    const gradeCell = row.find('.cell.grade').first();
    const gradeSpan = gradeCell.find('.grade').first();
    const gradeTarget = gradeSpan.length ? gradeSpan : gradeCell;
    const hasNeedsGradingIcon =
      gradeTarget.find(
        'img[alt*="Needs Grading" i], img[alt*="需要评分"], img[alt*="待批改"]',
      ).length > 0;

    const gradeClone = gradeTarget.clone();
    gradeClone.find('.pointsPossible, .eval-links, script, style').remove();
    const rawScoreVal = clean(gradeClone.text());
    const isPlaceholderScore =
      !rawScoreVal ||
      rawScoreVal === '-' ||
      rawScoreVal === '--' ||
      /^N\/?A$/i.test(rawScoreVal);

    const scoreText = isPlaceholderScore ? null : rawScoreVal;
    const score =
      scoreText !== null && /^-?\d+(?:\.\d+)?$/.test(scoreText) ? Number(scoreText) : null;

    const rawPointsPossible = clean(gradeCell.find('.pointsPossible').first().text())
      .replace(/^\//, '')
      .trim();
    const pointsPossible =
      rawPointsPossible && /^-?\d+(?:\.\d+)?$/.test(rawPointsPossible)
        ? Number(rawPointsPossible)
        : restCol?.pointsPossible ?? null;

    // 4. Activity status & Graded timestamp from .cell.activity
    const activityCell = row.find('.cell.activity').first();
    const rawActivityType = clean(
      activityCell.find('.activityType, .status').first().text(),
    );
    const rawLastActivity = clean(
      activityCell.find('.lastActivityDate, .timestamp').first().text(),
    );

    const status = normalizeGradeStatus(
      rawActivityType,
      rowClasses,
      scoreText !== null,
      hasNeedsGradingIcon,
      isCalculatedRow,
    );

    const gradedAtRaw = rawLastActivity || null;
    const gradedAt = parseFlexibleBbTimestamp(gradedAtRaw);

    // 5. Teacher feedback text (inline in row or hidden popup referenced by columnId)
    let feedback: string | null = null;
    const inlineFeedback = row
      .find('.grade_feedback, .gradeFeedback, .instructorFeedback, .feedback, .comment')
      .first();
    if (inlineFeedback.length > 0) {
      feedback = pageText(inlineFeedback.html() || '', pageUrl) || null;
    }
    if (!feedback && columnId) {
      const escapedId = columnId.replace(/([^a-zA-Z0-9_-])/g, '\\$1');
      const popupFeedback = $(
        `#comment_${escapedId}, #comment${escapedId}, #feedback_${escapedId}, #feedback${escapedId}, [data-feedback-for="${columnId}"]`,
      ).first();
      if (popupFeedback.length > 0) {
        feedback = pageText(popupFeedback.html() || '', pageUrl) || null;
      }
    }

    const objectRef = buildNativeObjectRef(
      course.id,
      contentId,
      baseUrl,
      hasAssignmentActionLink,
      category,
      options.catalog,
    );

    const itemId = columnId || `${course.id}:row-${index + 1}`;
    items.push({
      id: itemId,
      gradebookColumnId: columnId,
      courseId: course.id,
      contentId,
      title,
      category,
      dueAt,
      dueAtRaw,
      status,
      score,
      scoreText,
      pointsPossible,
      gradedAt,
      gradedAtRaw,
      feedback,
      objectRef,
    });
  });

  return {
    items,
    recognized: true,
    complete: warnings.length === 0,
    warnings,
  };
}

async function fetchRestGradebookColumns(
  client: Blackboard,
  courseId: string,
): Promise<{ columns: Map<string, RestGradebookColumn>; available: boolean }> {
  const columns = new Map<string, RestGradebookColumn>();
  const baseOrigin = new URL(client.baseUrl).origin;
  let nextPath: string | null = `/learn/api/public/v2/courses/${encodeURIComponent(courseId)}/gradebook/columns`;

  try {
    for (let page = 0; nextPath && page < 10; page++) {
      const target = new URL(nextPath, client.baseUrl);
      if (target.origin !== baseOrigin) {
        break;
      }
      const res = await client.http.get(target.href, {
        timeout: 15_000,
        headers: { accept: 'application/json' },
      });
      try {
        if (!res.ok()) {
          return { columns, available: page > 0 };
        }
        const text = await res.text();
        if (looksLikeLogin(text, res.url(), client.baseUrl)) {
          return { columns, available: false };
        }
        const payload = JSON.parse(text) as {
          results?: Array<Record<string, any>>;
          paging?: { nextPage?: string };
        };
        if (!Array.isArray(payload?.results)) {
          return { columns, available: page > 0 };
        }
        for (const col of payload.results) {
          if (!col || typeof col.id !== 'string' || !nativeId.test(col.id)) {
            continue;
          }
          const rawContentId =
            typeof col.contentId === 'string' && nativeId.test(col.contentId)
              ? col.contentId
              : null;
          const possible =
            typeof col.score?.possible === 'number' && Number.isFinite(col.score.possible)
              ? col.score.possible
              : null;
          const dueAt =
            typeof col.grading?.due === 'string'
              ? parseFlexibleBbTimestamp(col.grading.due)
              : null;
          columns.set(col.id, {
            id: col.id,
            name: typeof col.name === 'string' ? col.name : undefined,
            contentId: rawContentId,
            pointsPossible: possible,
            dueAt,
          });
        }
        nextPath =
          typeof payload.paging?.nextPage === 'string' && payload.paging.nextPage.trim()
            ? payload.paging.nextPage.trim()
            : null;
      } finally {
        await res.dispose();
      }
    }
    return { columns, available: true };
  } catch {
    // Gracefully degrade to HTML-only parsing when REST Gradebook API is unavailable or restricted.
    return { columns, available: false };
  }
}

export async function listGrades(courseInput: string) {
  if (!courseInput) {
    throw new Error('需要 course_id。');
  }

  const client = await Blackboard.open();
  try {
    const course = await resolveCourse(client, courseInput);
    const targetUrl = myGradesUrl(client.baseUrl, course.id);

    const { html, restResult } = await client.withSession(async () => {
      const res = await client.http.get(targetUrl, { timeout: 25_000 });
      let bodyText: string;
      try {
        bodyText = await res.text();
        if (res.status() === 401 || looksLikeLogin(bodyText, res.url(), client.baseUrl)) {
          throw new LoginRequired();
        }
        if (!res.ok()) {
          throw new Error(`读取成绩页面失败（HTTP ${res.status()}）`);
        }
        client.markValid();
      } finally {
        await res.dispose();
      }

      const rest = await fetchRestGradebookColumns(client, course.id);
      return { html: bodyText, restResult: rest };
    });

    const catalog = await cachedCatalog(course.id);
    const parsed = parseGrades(html, course, client.baseUrl, {
      restColumns: restResult.columns,
      catalog,
    });

    return {
      course,
      items: parsed.items,
      total: parsed.items.length,
      gradebookColumnsSource: restResult.available
        ? ('html+rest' as const)
        : ('html_only' as const),
      sourceUrl: targetUrl,
      fetchedAt: new Date().toISOString(),
      complete: parsed.complete,
      warnings: parsed.warnings,
      note: 'id（gradebookColumnId）与 list_todo 的 sourceId 原生对应；objectRef 仅基于原生 contentId 关联，不按标题相似度推断。',
    };
  } finally {
    await client.close();
  }
}
