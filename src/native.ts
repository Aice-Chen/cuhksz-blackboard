export const nativeId = /^_\d+_\d+$/;

export type LtiProvider = 'VeriGuide' | 'Zoom' | 'Panopto' | 'Turnitin' | 'LTI';

export interface LtiLaunchMetadata {
  provider: LtiProvider;
  placementId: string | null;
  launchUrl: string;
  wrapperUrl: string | null;
  interactiveOnly: true;
}

export interface AssignmentObjectRef {
  type: 'assignment';
  id: string;
  courseId: string;
  contentId: string;
  sourceUrl: string;
  readTool: 'get_assignment';
}

export interface LtiObjectRef {
  type: 'lti';
  id: string;
  courseId: string;
  contentId: string | null;
  provider: LtiProvider;
  placementId: string | null;
  sourceUrl: string;
  readTool: null;
  interactiveOnly: true;
}

export interface ContentResourceObjectRef {
  type: 'content_resource';
  id: string;
  courseId: string;
  contentId: string;
  sourceUrl: string | null;
  readTool: 'get_resource';
}

export type NativeObjectRef = AssignmentObjectRef | LtiObjectRef | ContentResourceObjectRef;

export function assignmentContentId(id: string, courseId: string): string {
  const raw = id?.startsWith(courseId + ':') ? id.slice(courseId.length + 1) : id;
  if (!nativeId.test(courseId) || !raw || !nativeId.test(raw)) {
    throw new Error('作业 ID 与课程不匹配，请使用工具返回的原生 ID。');
  }
  return raw;
}

export function assignmentUrl(base: string, courseId: string, contentId: string): string {
  assignmentContentId(contentId, courseId);
  const url = new URL('/webapps/assignment/uploadAssignment', base);
  url.search = new URLSearchParams({
    course_id: courseId,
    content_id: contentId,
    group_id: '',
    mode: 'view',
  }).toString();
  return url.href;
}

export function isAssignmentView(
  url: string,
  base: string,
  courseId: string,
  contentId?: string,
): boolean {
  let u: URL;
  try {
    u = new URL(url, base);
  } catch {
    return false;
  }
  const p = u.searchParams;
  if (
    u.origin !== new URL(base).origin ||
    u.username ||
    u.password ||
    u.pathname !== '/webapps/assignment/uploadAssignment'
  ) {
    return false;
  }
  if ([...p.keys()].some(k => !['course_id', 'content_id', 'group_id', 'mode'].includes(k))) {
    return false;
  }
  if ([...p.keys()].some(k => p.getAll(k).length !== 1)) {
    return false;
  }
  return (
    p.get('course_id') === courseId &&
    nativeId.test(p.get('content_id') || '') &&
    (!contentId || p.get('content_id') === contentId) &&
    p.get('mode') === 'view' &&
    !p.get('group_id')
  );
}

export function assignmentRef(
  url: string,
  base: string,
  courseId: string,
): AssignmentObjectRef | null {
  if (!isAssignmentView(url, base, courseId)) {
    return null;
  }
  const contentId = new URL(url, base).searchParams.get('content_id')!;
  return {
    type: 'assignment',
    id: `${courseId}:${contentId}`,
    courseId,
    contentId,
    sourceUrl: assignmentUrl(base, courseId, contentId),
    readTool: 'get_assignment',
  };
}

export function detectLtiLink(
  url: string | undefined,
  base: string,
  options: { nativeType?: string; title?: string } = {},
): LtiLaunchMetadata | null {
  if (!url) {
    return null;
  }
  let outer: URL;
  let baseOrigin: string;
  try {
    baseOrigin = new URL(base).origin;
    outer = new URL(url, base);
  } catch {
    return null;
  }
  if (outer.origin !== baseOrigin) {
    return null;
  }

  let inner: URL | null = null;
  if (/\/contentWrapper\.jsp$/i.test(outer.pathname)) {
    const wrappedHref = outer.searchParams.get('href');
    if (wrappedHref) {
      try {
        const candidate = new URL(wrappedHref, outer.origin);
        if (candidate.origin === baseOrigin) {
          inner = candidate;
        }
      } catch {
        inner = null;
      }
    }
  }

  const effective = inner ?? outer;
  const isBlti =
    /\/execute\/blti\//i.test(effective.pathname) ||
    effective.searchParams.has('blti_placement_id') ||
    outer.searchParams.has('blti_placement_id');
  const isPanopto = /\/webapps\/ppto-panopto/i.test(effective.pathname);
  const iconHint = options.nativeType || '';
  const isIconLti =
    /\b(veriguide|turnitin|panopto|zoom|lti)\b/i.test(iconHint) &&
    /\/webapps\//i.test(outer.pathname);

  if (!isBlti && !isPanopto && !isIconLti) {
    return null;
  }

  const placementId =
    effective.searchParams.get('blti_placement_id') ||
    outer.searchParams.get('blti_placement_id') ||
    null;

  const haystack = [
    iconHint,
    outer.searchParams.get('displayName') || '',
    effective.searchParams.get('displayName') || '',
    options.title || '',
    outer.pathname,
    effective.pathname,
  ].join(' ');

  let provider: LtiProvider = 'LTI';
  if (/veriguide/i.test(haystack) || placementId === '_68_1' || placementId === '_69_1') {
    provider = 'VeriGuide';
  } else if (/\bzoom\b/i.test(haystack) || placementId === '_82_1') {
    provider = 'Zoom';
  } else if (isPanopto || /panopto/i.test(haystack)) {
    provider = 'Panopto';
  } else if (/turnitin/i.test(haystack)) {
    provider = 'Turnitin';
  }

  return {
    provider,
    placementId,
    launchUrl: effective.href,
    wrapperUrl: inner ? outer.href : null,
    interactiveOnly: true,
  };
}

export function ltiRef(
  resourceId: string,
  url: string | undefined,
  base: string,
  courseId: string,
  options: { nativeType?: string; title?: string } = {},
): LtiObjectRef | null {
  const meta = detectLtiLink(url, base, options);
  if (!meta || !url) {
    return null;
  }
  const outer = new URL(url, base);
  let inner: URL | null = null;
  if (meta.wrapperUrl) {
    try {
      inner = new URL(meta.launchUrl);
    } catch {
      inner = null;
    }
  }
  const rawContentId =
    outer.searchParams.get('content_id') || inner?.searchParams.get('content_id') || null;
  const validContentId = rawContentId && nativeId.test(rawContentId) ? rawContentId : null;

  return {
    type: 'lti',
    id: resourceId,
    courseId,
    contentId: validContentId,
    provider: meta.provider,
    placementId: meta.placementId,
    sourceUrl: outer.href,
    readTool: null,
    interactiveOnly: true,
  };
}
