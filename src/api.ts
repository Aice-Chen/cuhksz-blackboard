import path from 'node:path';
import { config, dataDir, writeJson } from './store.js';
import { Blackboard, cachedCatalog, cachedCourses, findCourse } from './blackboard.js';
import { courseDirectory } from './download.js';
import type { Receipt } from './types.js';
import { readJson, key } from './store.js';
import { assignmentRef } from './native.js';

export function resourceReference(r: import('./types.js').Resource, baseUrl: string) {
  const objectRef = assignmentRef(r.url, baseUrl, r.courseId);
  return { ...r, objectType: objectRef ? 'assignment' : r.kind, objectRef, sourceUrl: r.url };
}

export async function listCourses(refresh = true) {
  if (!refresh) { const cached = await cachedCourses(); return { courses: cached, cached: true }; }
  const b = await Blackboard.open(); try { return { courses: await b.courses(), cached: false }; } finally { await b.close(); }
}
export async function listResources(courseId: string, refresh = true, parentId?: string, offset = 0, limit = 100) {
  const known = (await cachedCourses()).filter(c=>c.id === courseId || c.code.toUpperCase() === courseId.toUpperCase());
  if (known.length === 1) courseId = known[0].id;
  else if (known.length > 1) throw new Error('课程代码对应多个学期，请使用课程 ID。');
  let catalog = await cachedCatalog(courseId);
  if (!refresh && !catalog) throw new Error('该课程没有本地资源缓存，请先使用 refresh=true 扫描。');
  if (refresh || !catalog) {
    const b = await Blackboard.open(); try { const course = await findCourse(b, courseId); catalog = await b.scan(course); } finally { await b.close(); }
  }
  const root = path.resolve(await courseDirectory(catalog.course));
  const all = catalog.resources.filter(r=>parentId ? r.parentId === parentId : true);
  const resources = await Promise.all(all.slice(offset, offset+limit).map(async r => {
    const receipt = await readJson<Receipt | undefined>(path.join(dataDir, 'receipts', key(root + r.id) + '.json'), undefined);
    const { body, ...row } = r;
    return {...resourceReference(row, catalog.course.url), downloaded: !!receipt, localFile: receipt?.file, downloadedAt: receipt?.savedAt,
      ...(body ? { description: body.slice(0,300) } : {})};
  }));
  return { course: catalog.course, scannedAt: catalog.scannedAt, warnings: catalog.warnings, resources, total: all.length, nextOffset: offset+limit < all.length ? offset+limit : null,
    fetchedAt: catalog.scannedAt, cached: !refresh, complete: catalog.warnings.length === 0, sourceUrl: catalog.course.url,
    note: 'downloaded 表示历史下载记录；远端是否更新以及本地文件是否完整，会在下载时验证。' };
}
export async function getResource(courseId: string, resourceId: string, refresh = true) {
  if (!courseId || !resourceId) throw new Error('需要 course_id 和 list_resources 返回的 resource_id。');
  let catalog: Awaited<ReturnType<typeof cachedCatalog>>;
  if (refresh) {
    const b = await Blackboard.open();
    try { catalog = await b.scan(await findCourse(b, courseId)); } finally { await b.close(); }
  } else {
    const matches = (await cachedCourses()).filter(c => c.id === courseId || c.code.toUpperCase() === courseId.toUpperCase());
    if (matches.length !== 1) throw new Error('课程缓存缺失或课程代码有歧义，请刷新课程清单。');
    catalog = await cachedCatalog(matches[0].id);
  }
  if (!catalog) throw new Error('没有该课程的资源缓存，请使用 refresh=true。');
  const resource = catalog.resources.find(r => r.id === resourceId);
  if (!resource) throw new Error(catalog.warnings.length ? 'Content 扫描不完整，暂时无法确认该资源。' : '未找到资源，请刷新 list_resources。');
  return { course: catalog.course, resource: resourceReference(resource, catalog.course.url),
    children: catalog.resources.filter(r => r.parentId === resource.id).map(({ body, ...r }) => resourceReference(r, catalog.course.url)),
    sourceUrl: resource.url, fetchedAt: catalog.scannedAt, cached: !refresh, complete: catalog.warnings.length === 0,
    warnings: catalog.warnings, note: 'body 是 Content 条目的完整文字。文件返回引用；作业提交页详情使用 objectRef 中的 get_assignment。' };
}
export async function configureDownloads(root?: string, courseId?: string, directory?: string) {
  const cfg = await config();
  if (root) { if (!path.isAbsolute(root)) throw new Error('下载根目录必须是绝对路径'); cfg.downloadRoot = path.resolve(root); }
  if (courseId || directory) {
    if (!courseId || !directory || !path.isAbsolute(directory)) throw new Error('课程映射需要 course_id 和绝对路径 directory');
    cfg.courseDirectories[courseId] = path.resolve(directory);
  }
  await writeJson(path.join(dataDir, 'config.json'), cfg); return cfg;
}
