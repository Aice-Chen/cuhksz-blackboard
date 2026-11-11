export const nativeId = /^_\d+_\d+$/;
export function assignmentContentId(id: string, courseId: string): string {
  const raw = id?.startsWith(courseId + ':') ? id.slice(courseId.length + 1) : id;
  if (!nativeId.test(courseId) || !raw || !nativeId.test(raw)) throw new Error('作业 ID 与课程不匹配，请使用工具返回的原生 ID。');
  return raw;
}
export function assignmentUrl(base: string, courseId: string, contentId: string): string {
  assignmentContentId(contentId, courseId);
  const url = new URL('/webapps/assignment/uploadAssignment', base);
  url.search = new URLSearchParams({ course_id: courseId, content_id: contentId, group_id: '', mode: 'view' }).toString();
  return url.href;
}
export function isAssignmentView(url: string, base: string, courseId: string, contentId?: string): boolean {
  const u = new URL(url, base), p = u.searchParams;
  if (u.origin !== new URL(base).origin || u.username || u.password || u.pathname !== '/webapps/assignment/uploadAssignment') return false;
  if ([...p.keys()].some(k => !['course_id', 'content_id', 'group_id', 'mode'].includes(k))) return false;
  if ([...p.keys()].some(k => p.getAll(k).length !== 1)) return false;
  return p.get('course_id') === courseId && nativeId.test(p.get('content_id') || '') &&
    (!contentId || p.get('content_id') === contentId) && p.get('mode') === 'view' && !p.get('group_id');
}
export function assignmentRef(url: string, base: string, courseId: string) {
  if (!isAssignmentView(url, base, courseId)) return null;
  const contentId = new URL(url, base).searchParams.get('content_id')!;
  return { type: 'assignment' as const, id: `${courseId}:${contentId}`, courseId, contentId,
    sourceUrl: assignmentUrl(base, courseId, contentId), readTool: 'get_assignment' as const };
}
