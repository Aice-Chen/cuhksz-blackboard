import { load, type CheerioAPI } from 'cheerio';
import { isAnnouncement, isFile, isFolder, pageText, urlOf } from './parse.js';
import { assignmentRef, nativeId } from './native.js';
import { announcementDate } from './announcement-parser.js';
import type { Course } from './types.js';

const clean = (s: string): string => s.replace(/\s+/g, ' ').trim();

export interface SubToolEntry {
  title: string;
  readTool: 'list_grades' | 'list_calendar' | 'list_announcements';
  support: 'read';
}

export interface RubricCriterionRow {
  criterion: string;
  level: string | null;
  points: string | null;
  feedback: string | null;
}

export interface AttemptSummary {
  attemptId: string | null;
  label: string;
  submittedAtRaw: string | null;
  score: string | null;
  isCurrent: boolean;
}

function classifyMenuEntryTool(
  u: URL | null,
  url: string | undefined,
  sameOrigin: boolean,
  sameCourse: boolean,
  toolId: string | null,
  title: string,
): {
  readTool: 'list_resources' | 'list_announcements' | 'list_grades' | 'list_calendar' | null;
  support: 'read' | 'entry_only';
  isToolsHub: boolean;
} {
  if (!u || !url || !sameOrigin) {
    return { readTool: null, support: 'entry_only', isToolsHub: false };
  }

  const entryCourseId = u.searchParams.get('course_id');
  const compatibleCourse = !entryCourseId || entryCourseId === u.searchParams.get('course_id');
  void compatibleCourse;

  // 1. Content area folder
  if (sameCourse && isFolder(url) && !isAnnouncement(url)) {
    return { readTool: 'list_resources', support: 'read', isToolsHub: false };
  }

  // 2. Announcements (direct endpoint or launchLink tool)
  if (
    ((sameCourse || !entryCourseId) && isAnnouncement(url) && !isFolder(url)) ||
    (sameCourse &&
      u.searchParams.has('tool_id') &&
      (toolId === '_134_1' ||
        /^(?:Announcements|My Announcements|公告|课程公告|通知)$/i.test(title)))
  ) {
    return { readTool: 'list_announcements', support: 'read', isToolsHub: false };
  }

  // 3. My Grades (direct myGrades URL or launchLink tool)
  if (
    ((sameCourse || !entryCourseId) &&
      /\/webapps\/bb-mygrades-[^/]+\/myGrades\b/i.test(u.pathname)) ||
    (sameCourse &&
      u.searchParams.has('tool_id') &&
      (toolId === '_158_1' || /^(?:My Grades|Grades|我的成绩|成绩)$/i.test(title)))
  ) {
    return { readTool: 'list_grades', support: 'read', isToolsHub: false };
  }

  // 4. Calendar (direct calendar URL or launchLink tool)
  if (
    ((sameCourse || !entryCourseId) && /\/webapps\/calendar\//i.test(u.pathname)) ||
    (sameCourse &&
      u.searchParams.has('tool_id') &&
      (toolId === '_138_1' || /^(?:Calendar|Course Calendar|日历|课程日历)$/i.test(title)))
  ) {
    return { readTool: 'list_calendar', support: 'read', isToolsHub: false };
  }

  // 5. Tools secondary directory hub (tool_id=_9_1 or course_tools_area)
  if (
    (sameCourse &&
      (/\/webapps\/blackboard\/execute\/course\/tools\/settings\b/i.test(u.pathname) ||
        u.searchParams.get('family') === 'course_tools_area')) ||
    (sameCourse &&
      u.searchParams.has('tool_id') &&
      (toolId === '_9_1' || /^(?:Tools|Course Tools|工具|课程工具)$/i.test(title)))
  ) {
    return { readTool: null, support: 'entry_only', isToolsHub: true };
  }

  return { readTool: null, support: 'entry_only', isToolsHub: false };
}

export function parseCourseEntries(html: string, course: Course) {
  const $ = load(html);
  const entries: any[] = [];
  const modules: any[] = [];
  const warnings: string[] = [];
  const courseOrigin = new URL(course.url).origin;

  const nativeMenu = $('#courseMenuPalette_contents');
  const menu = nativeMenu.length
    ? nativeMenu.first()
    : $('nav[aria-label="Course Menu"]').first();

  menu.find('a[href]').each((_, el) => {
    const a = $(el);
    const rawHref = a.attr('href') || '';
    const url = urlOf(rawHref, course.url);
    const u = url ? new URL(url) : null;
    const sameOrigin = Boolean(u && u.origin === courseOrigin);
    const entryCourseId = u?.searchParams.get('course_id') || null;
    const sameCourse = Boolean(sameOrigin && entryCourseId === course.id);
    const content = Boolean(url && sameCourse && isFolder(url) && !isAnnouncement(url));
    const title = clean(a.text());
    const toolId = u?.searchParams.get('tool_id') || null;

    const type = content
      ? 'content_area'
      : !u
        ? 'unsupported'
        : !sameOrigin
          ? 'external'
          : sameCourse && u.searchParams.has('tool_id')
            ? 'tool'
            : sameCourse && u.searchParams.has('toc_id')
              ? 'course_link'
              : 'link';

    const nativeEntryId =
      a.closest('[id^="paletteItem:"]').attr('id')?.replace('paletteItem:', '') || null;

    const courseScopedOrGlobalTool =
      sameCourse || (sameOrigin && !entryCourseId && Boolean(u));
    const classification = courseScopedOrGlobalTool
      ? classifyMenuEntryTool(u, url, sameOrigin, sameCourse, toolId, title)
      : { readTool: null, support: 'entry_only' as const, isToolsHub: false };

    const subTools: SubToolEntry[] | undefined = classification.isToolsHub
      ? [
          { title: 'My Grades', readTool: 'list_grades', support: 'read' },
          { title: 'Calendar', readTool: 'list_calendar', support: 'read' },
        ]
      : undefined;

    entries.push({
      id: nativeEntryId ? `${course.id}:${nativeEntryId}` : null,
      nativeId: nativeEntryId,
      courseId: course.id,
      title,
      type,
      sourceUrl: url || null,
      contentId: content ? u!.searchParams.get('content_id') : null,
      toolId,
      readTool: classification.readTool,
      resourceId: content ? `${course.id}:${u!.searchParams.get('content_id')}` : null,
      support: classification.support,
      ...(classification.isToolsHub
        ? {
            availableReadTools: ['list_grades', 'list_calendar'] as const,
            subTools,
          }
        : {}),
    });
  });

  $('[id^="module:"]').each((_, el) => {
    const node = $(el);
    const id = node.attr('id')!.slice('module:'.length);
    if (!nativeId.test(id)) {
      return;
    }
    const title = clean(node.find('h2, h3, .portletTitle').first().text());
    let readTool:
      | 'list_todo'
      | 'list_announcements'
      | 'list_grades'
      | 'list_calendar'
      | null = id === '_58_1' ? 'list_todo' : id === '_1_1' ? 'list_announcements' : null;

    if (!readTool) {
      const moduleHrefs = node
        .find('a[href]')
        .toArray()
        .map(link => urlOf($(link).attr('href'), course.url))
        .filter((href): href is string => Boolean(href));

      if (
        moduleHrefs.some(href => /\/webapps\/bb-mygrades-[^/]+\/myGrades\b/i.test(href)) ||
        /^(?:My Grades|Grades|我的成绩)$/i.test(title)
      ) {
        readTool = 'list_grades';
      } else if (
        moduleHrefs.some(href => /\/webapps\/calendar\//i.test(href)) ||
        /^(?:Calendar|My Calendar|Course Calendar|日历|我的日历)$/i.test(title)
      ) {
        readTool = 'list_calendar';
      } else if (
        moduleHrefs.some(href => isAnnouncement(href)) ||
        /^(?:My Announcements|Announcements|我的公告|公告)$/i.test(title)
      ) {
        readTool = 'list_announcements';
      }
    }

    modules.push({
      id,
      title,
      type: 'module',
      sourceUrl: course.url,
      readTool,
      support: readTool ? 'read' : 'entry_only',
    });
  });

  if (!menu.length) {
    warnings.push('未识别到课程菜单，不能确认入口列表完整。');
  }
  if (menu.length && !entries.length) {
    warnings.push('课程菜单未找到可解析入口。');
  }

  return { entries, modules, complete: warnings.length === 0, warnings };
}

function extractRubricRows($: CheerioAPI): RubricCriterionRow[] {
  const rows: RubricCriterionRow[] = [];
  const seenCriteria = new Set<string>();

  // 1. Standard Blackboard Rubric Table Grid
  $(
    'table.rubricGrid, table.rubricTable, table.rubricGradingTable, .rubricControlContainer table.rubricGrid',
  ).each((_, tableEl) => {
    const table = $(tableEl);
    const colHeaders = table
      .find('thead th')
      .toArray()
      .map(th => clean($(th).text()));

    table.find('tbody tr').each((__, trEl) => {
      const tr = $(trEl);
      if (tr.hasClass('rubricFeedbackRow')) {
        return;
      }
      const headerCell = tr.children('th, td.rubricRowHeader').first();
      const firstCell = headerCell.length ? headerCell : tr.children('td').first();
      if (!firstCell.length) {
        return;
      }
      const criterionTitleEl = firstCell.find('.criterionTitle, .rubricCriterion').first();
      const criterion = clean(
        criterionTitleEl.length ? criterionTitleEl.text() : firstCell.text(),
      );
      if (!criterion) {
        return;
      }

      const selectedCell = tr
        .find('td.selectedCell, td.selected, td.rubricSelectedCell, .selectedCell')
        .first();

      let level: string | null = null;
      let points: string | null = null;
      let feedback: string | null = null;

      if (selectedCell.length) {
        const levelNode = selectedCell
          .find('.levelTitle, .rubricCellHeader, .levelHeader')
          .first();
        if (levelNode.length) {
          level = clean(levelNode.text()) || null;
        } else {
          const allCells = tr.children('th, td').toArray();
          const colIdx = allCells.findIndex(c => c === selectedCell[0]);
          if (colIdx > 0 && colHeaders[colIdx]) {
            level = colHeaders[colIdx];
          }
        }

        const pointsNode = selectedCell
          .find('.rubricPoints, .points, .rangeValue, .selectedPoints')
          .first();
        if (pointsNode.length) {
          points = clean(pointsNode.text()) || null;
        } else {
          const rawCellText = clean(selectedCell.text());
          const ptsMatch = rawCellText.match(/(\d+(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?\s*(?:pts|points|分)?)/i);
          if (ptsMatch) {
            points = clean(ptsMatch[1]);
          }
        }

        const fbNode = selectedCell.find('.criterionFeedback, .rubricFeedback').first();
        if (fbNode.length) {
          feedback = clean(fbNode.text()) || null;
        }
      }

      if (!points) {
        const rowPoints = tr.find('.criterionScore, .criterionPoints, .points').first();
        if (rowPoints.length) {
          points = clean(rowPoints.text()) || null;
        }
      }
      if (!feedback) {
        const rowFb = tr.find('.criterionFeedback, .rubricFeedback').first();
        if (rowFb.length) {
          feedback = clean(rowFb.text()) || null;
        } else if (tr.next().hasClass('rubricFeedbackRow')) {
          feedback = clean(tr.next().text()) || null;
        }
      }

      const dedupeKey = `${criterion}::${level ?? ''}::${points ?? ''}`;
      if (!seenCriteria.has(dedupeKey)) {
        seenCriteria.add(dedupeKey);
        rows.push({ criterion, level, points, feedback });
      }
    });
  });

  // 2. Blackboard Inline Grader List-Mode Rubric
  $(
    '.rubricGradingList .rubricGradingRow, .rubricGradingList .rubricGradingItem, .rubricCriteria > li, [data-rubric-criterion]',
  ).each((_, itemEl) => {
    const item = $(itemEl);
    const criterion =
      clean(
        item
          .find('.criterionName, .criterionTitle, h4, .rubricCriterionTitle')
          .first()
          .text(),
      ) || clean(item.attr('data-rubric-criterion') || '');
    if (!criterion) {
      return;
    }
    const level =
      clean(item.find('.selectedLevel, .levelTitle, .levelName').first().text()) || null;
    const points =
      clean(
        item.find('.criterionPoints, .rubricPoints, .points, .criterionScore').first().text(),
      ) || null;
    const feedback =
      clean(item.find('.criterionFeedback, .rubricFeedback, .feedback').first().text()) ||
      null;

    const dedupeKey = `${criterion}::${level ?? ''}::${points ?? ''}`;
    if (!seenCriteria.has(dedupeKey)) {
      seenCriteria.add(dedupeKey);
      rows.push({ criterion, level, points, feedback });
    }
  });

  return rows;
}

function extractAttemptsSummary(
  $: CheerioAPI,
  sourceUrl: string,
  currentAttemptId: string | null,
): AttemptSummary[] {
  const attempts: AttemptSummary[] = [];
  const seen = new Set<string>();

  $('#attemptList li, .attemptList li, #attemptsTable tbody tr').each((_, el) => {
    const node = $(el);
    const linkHref = node.find('a[href]').first().attr('href');
    const resolvedLink = urlOf(linkHref, sourceUrl);
    const hrefAttemptId = resolvedLink
      ? new URL(resolvedLink).searchParams.get('attempt_id')
      : null;
    const attrAttemptId =
      node.attr('data-attempt-id') ||
      hrefAttemptId ||
      node.attr('id')?.match(/_\d+_\d+/)?.[0] ||
      null;
    const attemptId = attrAttemptId && nativeId.test(attrAttemptId) ? attrAttemptId : attrAttemptId;

    const dateStamp = clean(node.find('.dateStamp, .attemptDate').first().text()) || null;
    const rawScore = clean(node.find('.attemptGrade, .grade, .score').first().text());
    const score = rawScore && rawScore !== '-' && rawScore !== '--' ? rawScore : null;

    const labelClone = node.clone();
    labelClone.find('.dateStamp, .attemptDate, .attemptGrade, .grade, .score').remove();
    const label = clean(labelClone.text()) || (attemptId ? `Attempt (${attemptId})` : 'Attempt');

    const isCurrent =
      node.hasClass('active') ||
      node.hasClass('current') ||
      node.hasClass('currentAttempt') ||
      node.hasClass('selected') ||
      node.attr('aria-current') === 'true' ||
      Boolean(currentAttemptId && attemptId === currentAttemptId);

    const keyId = attemptId || `${label}:${dateStamp ?? ''}`;
    if (!seen.has(keyId)) {
      seen.add(keyId);
      attempts.push({
        attemptId,
        label,
        submittedAtRaw: dateStamp,
        score,
        isCurrent,
      });
    }
  });

  if (attempts.length === 0) {
    $('select#attempt_id option, select[name="attempt_id"] option, select#attemptSelect option').each(
      (_, optEl) => {
        const opt = $(optEl);
        const val = clean(opt.attr('value') || '');
        let attemptId: string | null = null;
        if (nativeId.test(val)) {
          attemptId = val;
        } else {
          const resolved = urlOf(val, sourceUrl);
          if (resolved) {
            attemptId = new URL(resolved).searchParams.get('attempt_id');
          }
        }
        const label = clean(opt.text());
        if (!label) {
          return;
        }
        const isCurrent =
          opt.is('[selected]') || Boolean(currentAttemptId && attemptId === currentAttemptId);
        const keyId = attemptId || label;
        if (!seen.has(keyId)) {
          seen.add(keyId);
          attempts.push({
            attemptId,
            label,
            submittedAtRaw: null,
            score: null,
            isCurrent,
          });
        }
      },
    );
  }

  return attempts;
}

export function parseAssignment(html: string, sourceUrl: string, courseId: string) {
  const $ = load(html);
  const warnings: string[] = [];
  const ref = assignmentRef(sourceUrl, sourceUrl, courseId);
  if (!ref) {
    throw new Error('作业地址无效。');
  }

  const upload = $('#stepcontent1 #instructions .field').first();
  const review = $('#inlineGrader #instructionId').first();
  const instructions = upload.length ? upload : review;
  const view = upload.length
    ? 'upload'
    : review.length && $('#assignmentInfo').length
      ? 'submission_history'
      : 'unknown';

  const metadata: { label: string; value: string }[] = [];
  $('#stepcontent1 #metadata .metaSection').each((_, el) => {
    const field = $(el).find('.metaField').clone();
    field.find('span,br').before(' ');
    metadata.push({
      label: clean($(el).find('.metaLabel').text()),
      value: clean(field.text()),
    });
  });

  $('#assignmentInfo h3').each((_, el) => {
    const values = $(el).nextUntil('h3').filter('p');
    if (values.length) {
      metadata.push({
        label: clean($(el).text()),
        value: clean(values.text()),
      });
    }
  });

  const pointsText = clean($('#aggregateGrade_pointsPossible').text());
  const normalizedPointsText = pointsText.replace(/^\//, '').trim();
  if (pointsText) {
    metadata.push({ label: 'Points Possible', value: normalizedPointsText });
  }

  // Extract actual student score from #aggregateGrade without including #aggregateGrade_pointsPossible
  let scoreRaw: string | null = null;
  let needsGradingFromBadge = false;
  const aggNode = $('#aggregateGrade').first();
  if (aggNode.length > 0) {
    if (aggNode.find('img[alt*="Needs Grading" i], img[alt*="需要评分"], img[alt*="待批改"]').length > 0) {
      needsGradingFromBadge = true;
    }
    let extractedScore = '';
    if (aggNode.is('input')) {
      extractedScore = clean(String(aggNode.attr('value') ?? ''));
    } else {
      const clone = aggNode.clone();
      clone.find('#aggregateGrade_pointsPossible').remove();
      const nestedInput = clone.find('input').first();
      if (nestedInput.length > 0) {
        extractedScore = clean(String(nestedInput.attr('value') ?? ''));
      } else {
        extractedScore = clean(clone.text());
      }
    }
    if (
      extractedScore &&
      extractedScore !== '-' &&
      extractedScore !== '--' &&
      !/^N\/?A$/i.test(extractedScore)
    ) {
      scoreRaw = extractedScore;
    }
  }

  const score =
    scoreRaw !== null && /^-?\d+(?:\.\d+)?$/.test(scoreRaw) ? Number(scoreRaw) : null;
  const fallbackMetaPoints =
    metadata.find(m => /^(?:Points Possible|满分|总分)$/i.test(m.label))?.value || '';
  const effectivePointsRaw = normalizedPointsText || fallbackMetaPoints || null;
  const pointsPossible =
    effectivePointsRaw !== null && /^-?\d+(?:\.\d+)?$/.test(effectivePointsRaw)
      ? Number(effectivePointsRaw)
      : null;

  // Explicit grading status detection (never inferred from missing elements!)
  const explicitStatusText = clean(
    $(
      '#currentAttempt_status, #currentAttempt_gradeStatus, .attemptStatus, .gradeStatus, #gradingPanel .gradeStatus',
    )
      .first()
      .text(),
  );
  let gradingStatus: string | null = null;
  if (
    needsGradingFromBadge ||
    /needs\s*grading|需要评分|待批改/i.test(explicitStatusText)
  ) {
    gradingStatus = 'Needs Grading';
  } else if (/\bgraded\b|已评分|已批改/i.test(explicitStatusText)) {
    gradingStatus = 'Graded';
  } else if (/\bsubmitted\b|已提交/i.test(explicitStatusText)) {
    gradingStatus = 'Submitted';
  } else if (/in\s*progress|进行中/i.test(explicitStatusText)) {
    gradingStatus = 'In Progress';
  } else if (explicitStatusText) {
    gradingStatus = explicitStatusText;
  } else if (scoreRaw !== null) {
    gradingStatus = 'Graded';
  }

  // Teacher feedback extraction (never reads form <textarea>/<input>)
  const feedbackContainer = $(
    '#currentAttempt_feedback, #AttemptGrading_feedback, #feedbackText, #feedbackToLearner, .gradeFeedback, .instructorFeedback, .feedbackComment',
  ).first();
  const feedback = feedbackContainer.length
    ? pageText(feedbackContainer.html() || '', sourceUrl) || null
    : null;

  // Student submission comments / text submission read-only view
  const studentCommentParts: string[] = [];
  $(
    '#submissionTextView, #currentAttempt_submissionText, #currentAttempt_comments, #currentAttempt_submissionComments, #studentComments, .studentComments, .submissionComments',
  ).each((_, el) => {
    const extracted = pageText($(el).html() || '', sourceUrl);
    if (extracted && !studentCommentParts.includes(extracted)) {
      studentCommentParts.push(extracted);
    }
  });
  const studentComments =
    studentCommentParts.length > 0 ? studentCommentParts.join('\n\n') : null;

  const rubric = extractRubricRows($);

  const dueAtRaw =
    metadata.find(m => /^(Due Date|截止日期|到期日期)$/i.test(m.label))?.value || null;
  const dueAt = dueAtRaw
    ? announcementDate(dueAtRaw) || announcementDate(`${dueAtRaw} CST`)
    : null;
  if (dueAtRaw && !dueAt) {
    warnings.push('系统截止时间格式未识别，已保留原文。');
  }

  const baseOrigin = new URL(sourceUrl).origin;
  const links = new Map<string, { name: string; url: string; type: string }>();
  instructions
    .add($('#assignmentInfo'))
    .find('a[href],img[src],iframe[src],video[src],audio[src],source[src]')
    .each((_, el) => {
      const a = $(el);
      const url = urlOf(a.attr('href') || a.attr('src'), sourceUrl);
      if (!url) {
        return;
      }
      const u = new URL(url);
      if (u.username || u.password) {
        return;
      }
      links.set(url, {
        name:
          clean(a.text()) ||
          a.attr('alt') ||
          decodeURIComponent(u.pathname.split('/').pop() || 'link'),
        url,
        type:
          isFile(url) && u.origin === baseOrigin
            ? 'file'
            : el.name === 'img'
              ? 'image'
              : 'link',
      });
    });

  const submissionFiles: {
    name: string;
    url: string;
    attemptId: string | null;
    fileId: string | null;
  }[] = [];
  $('#currentAttempt_submissionList a.dwnldBtn[href]').each((_, el) => {
    const a = $(el);
    const url = urlOf(a.attr('href'), sourceUrl);
    if (!url) {
      return;
    }
    const u = new URL(url);
    if (
      u.origin !== baseOrigin ||
      u.pathname !== '/webapps/assignment/download' ||
      u.searchParams.get('course_id') !== courseId
    ) {
      return;
    }
    submissionFiles.push({
      name:
        clean(a.closest('li').find('a.attachment').text()) ||
        u.searchParams.get('fileName') ||
        'file',
      url,
      attemptId: u.searchParams.get('attempt_id'),
      fileId: u.searchParams.get('file_id'),
    });
  });

  const distinctAttemptIds = [
    ...new Set(submissionFiles.map(f => f.attemptId).filter(Boolean)),
  ];
  const currentAttemptId =
    distinctAttemptIds.length === 1
      ? distinctAttemptIds[0]!
      : $('#currentAttempt_label').attr('data-attempt-id') || null;

  const attempts = extractAttemptsSummary($, sourceUrl, currentAttemptId);

  if (view === 'unknown') {
    warnings.push('未识别作业说明或提交历史页面，不能确认内容完整。');
  }
  const title =
    clean($('#pageTitleText').text()).replace(
      /^(?:Upload Assignment|Review Submission History)\s*:\s*/i,
      '',
    ) || null;
  if (!title) {
    warnings.push('未识别作业标题。');
  }

  return {
    ...ref,
    title,
    view,
    body: instructions.length ? pageText(instructions.html() || '', sourceUrl) : '',
    metadata,
    dueAt,
    dueAtRaw,
    dueAtPrecision: dueAt
      ? /\d:\d{2}:\d{2}/.test(dueAtRaw!)
        ? ('second' as const)
        : ('minute' as const)
      : null,
    links: [...links.values()],
    score,
    scoreRaw,
    pointsPossible,
    gradingStatus,
    feedback,
    studentComments,
    rubric,
    attempts,
    grade: {
      status: gradingStatus,
      score,
      scoreRaw,
      pointsPossible,
      feedback,
      rubric,
    },
    submission: {
      status: gradingStatus,
      scope: 'displayed_attempt' as const,
      attemptId: currentAttemptId,
      submittedAtRaw: clean($('#currentAttempt_label .dateStamp').text()) || null,
      comments: studentComments,
      files: submissionFiles,
      attempts,
      note: '仅返回当前页面显示的记录；不推断提交状态，不枚举全部尝试。',
    },
    complete: warnings.length === 0,
    warnings,
  };
}
