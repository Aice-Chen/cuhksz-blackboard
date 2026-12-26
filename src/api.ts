import fs from 'node:fs/promises';
import path from 'node:path';
import { config, getDataDir, key, readJson, writeJson } from './store.js';
import {
  Blackboard,
  cachedCatalog,
  cachedCourses,
  getCourseFile,
} from './blackboard.js';
import { courseDirectory } from './download.js';
import { LoginRequired, type Catalog, type Course, type ProbedFileMetadata, type Receipt, type Resource } from './types.js';
import { assignmentRef, ltiRef } from './native.js';
import {
  parseCuhkszTerm,
  type EnrichedCourse,
  type EnrichedResource,
  type ResourceAttachmentSummary,
} from './parse.js';

export const COURSE_CACHE_TTL_MS = 5 * 60 * 1000;

export interface CourseLookupOptions {
  maxAgeMs?: number;
  forceRefresh?: boolean;
}

export function matchCourses<T extends Course>(courses: readonly T[], courseInput: string): T[] {
  const upper = courseInput.toUpperCase();
  return courses.filter(c => c.id === courseInput || c.code.toUpperCase() === upper);
}

export async function getCachedOrLiveCourses(
  client: Blackboard,
  options: CourseLookupOptions = {},
): Promise<{ courses: EnrichedCourse[]; cached: boolean }> {
  const maxAgeMs = options.maxAgeMs ?? COURSE_CACHE_TTL_MS;
  if (!options.forceRefresh && maxAgeMs > 0) {
    const stat = await fs.stat(getCourseFile()).catch(() => undefined);
    if (stat) {
      const ageMs = Date.now() - stat.mtimeMs;
      if (ageMs <= maxAgeMs && ageMs >= -60_000) {
        const cached = (await cachedCourses()) as EnrichedCourse[];
        if (cached.length > 0) {
          return { courses: cached, cached: true };
        }
      }
    }
  }
  const live = (await client.courses()) as EnrichedCourse[];
  return { courses: live, cached: false };
}

export async function resolveCourse(
  client: Blackboard,
  courseInput: string,
  options: CourseLookupOptions = {},
): Promise<EnrichedCourse> {
  const { courses, cached } = await getCachedOrLiveCourses(client, options);
  const matches = matchCourses(courses, courseInput);
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length > 1) {
    throw new Error('课程代码对应多个学期，请使用课程 ID。');
  }
  if (cached) {
    const live = (await client.courses()) as EnrichedCourse[];
    const liveMatches = matchCourses(live, courseInput);
    if (liveMatches.length === 1) {
      return liveMatches[0];
    }
    if (liveMatches.length > 1) {
      throw new Error('课程代码对应多个学期，请使用课程 ID。');
    }
  }
  throw new Error('找不到课程，请先调用 list_courses。');
}

function collectDirectAttachments(
  resource: Resource | EnrichedResource,
  allResources?: readonly Resource[],
): ResourceAttachmentSummary[] | undefined {
  const enriched = resource as EnrichedResource;
  if (Array.isArray(enriched.attachments) && enriched.attachments.length > 0) {
    return enriched.attachments;
  }
  if (!allResources) {
    return undefined;
  }
  const prefix = `${resource.id}:attachment:`;
  const children = allResources.filter(
    item => item.parentId === resource.id && item.id.startsWith(prefix),
  );
  if (children.length === 0) {
    return undefined;
  }
  return children.map(child => ({
    id: child.id,
    name: child.name,
    url: child.downloadUrl || child.url,
    kind: child.kind === 'file' ? 'file' : 'link',
  }));
}

export function resourceReference(
  r: Resource | EnrichedResource,
  baseUrl: string,
  allResources?: readonly Resource[],
) {
  const enriched = r as EnrichedResource;
  const assignRef = assignmentRef(r.url, baseUrl, r.courseId);
  const ltiObjectRef = !assignRef
    ? ltiRef(r.id, r.url, baseUrl, r.courseId, {
        nativeType: enriched.nativeType,
        title: r.name,
      })
    : null;
  const objectRef = assignRef || ltiObjectRef || null;
  const objectType = assignRef ? 'assignment' : ltiObjectRef ? 'lti' : r.kind;
  const attachments = collectDirectAttachments(r, allResources);

  return {
    ...r,
    ...(attachments ? { attachments } : {}),
    objectType,
    objectRef,
    sourceUrl: r.url,
  };
}

export interface CourseFilterOptions {
  onlyAvailable?: boolean;
  term?: string;
}

export function filterCourses<T extends Course & { available?: boolean }>(
  courses: readonly T[],
  options: CourseFilterOptions = {},
): T[] {
  let filtered = [...courses];
  if (options.onlyAvailable) {
    filtered = filtered.filter(c => c.available !== false);
  }
  const rawTerm = options.term?.trim();
  if (rawTerm) {
    const normalizedCodeTerm = /^\d{2}(?:10|20|30)$/.test(rawTerm)
      ? parseCuhkszTerm(`XX0000${rawTerm}:`)?.toLowerCase()
      : undefined;
    const needle = rawTerm.toLowerCase();
    filtered = filtered.filter(c => {
      const courseTerm = (c.term ?? '').toLowerCase();
      if (!courseTerm) {
        return false;
      }
      if (normalizedCodeTerm && courseTerm === normalizedCodeTerm) {
        return true;
      }
      return courseTerm === needle || courseTerm.includes(needle);
    });
  }
  return filtered;
}

export async function listCourses(refresh = true, options: CourseFilterOptions = {}) {
  if (!refresh) {
    const cached = filterCourses((await cachedCourses()) as EnrichedCourse[], options);
    return { courses: cached, cached: true };
  }
  const b = await Blackboard.open();
  try {
    const live = filterCourses((await b.courses()) as EnrichedCourse[], options);
    return { courses: live, cached: false };
  } finally {
    await b.close();
  }
}

export async function listResources(
  courseId: string,
  refresh = false,
  parentId?: string,
  offset = 0,
  limit = 100,
) {
  let catalog: Catalog | undefined;
  if (!refresh) {
    const known = matchCourses(await cachedCourses(), courseId);
    if (known.length > 1) {
      throw new Error('课程代码对应多个学期，请使用课程 ID。');
    }
    if (known.length === 1) {
      catalog = await cachedCatalog(known[0].id);
    } else if (/^_\d+_\d+$/.test(courseId)) {
      catalog = await cachedCatalog(courseId);
    }
  }

  const needScan = refresh || !catalog;
  if (needScan) {
    const b = await Blackboard.open();
    try {
      const course = await resolveCourse(b, courseId);
      catalog = await b.scan(course);
    } finally {
      await b.close();
    }
  }

  if (!catalog) {
    throw new Error('该课程没有可用的资源目录缓存。');
  }

  const root = path.resolve(await courseDirectory(catalog.course));
  const dir = getDataDir();
  const all = catalog.resources.filter(r => (parentId ? r.parentId === parentId : true));
  const resources = await Promise.all(
    all.slice(offset, offset + limit).map(async r => {
      const receipt = await readJson<Receipt | undefined>(
        path.join(dir, 'receipts', `${key(root + r.id)}.json`),
        undefined,
      );
      const { body, ...row } = r;
      return {
        ...resourceReference(row, catalog!.course.url, catalog!.resources),
        downloaded: Boolean(receipt),
        localFile: receipt?.file,
        downloadedAt: receipt?.savedAt,
        ...(body ? { description: body.slice(0, 300) } : {}),
      };
    }),
  );

  return {
    course: catalog.course,
    scannedAt: catalog.scannedAt,
    warnings: catalog.warnings,
    resources,
    total: all.length,
    nextOffset: offset + limit < all.length ? offset + limit : null,
    fetchedAt: catalog.scannedAt,
    cached: !needScan,
    complete: catalog.warnings.length === 0,
    sourceUrl: catalog.course.url,
    note: 'downloaded 表示历史下载记录；远端是否更新以及本地文件是否完整，会在下载时验证。',
  };
}

export interface ProbedResourceFields {
  resolvedFileName: string | null;
  mimeType: string | null;
  sizeBytes: number | null;
  etag?: string | null;
  lastModified?: string | null;
}

export interface GetResourceOptions {
  probe?: boolean;
}

function applyProbedMetadata<T extends object>(
  target: T,
  meta: ProbedFileMetadata | undefined,
): T & Partial<ProbedResourceFields> {
  if (!meta) {
    return target;
  }
  return {
    ...target,
    resolvedFileName: meta.fileName,
    mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes,
    ...(meta.etag ? { etag: meta.etag } : {}),
    ...(meta.lastModified ? { lastModified: meta.lastModified } : {}),
  };
}

export async function getResource(
  courseId: string,
  resourceId: string,
  refresh = false,
  options: boolean | GetResourceOptions = false,
) {
  if (!courseId || !resourceId) {
    throw new Error('需要 course_id 和 list_resources 返回的 resource_id。');
  }
  const shouldProbe = typeof options === 'boolean' ? options : Boolean(options?.probe);

  let catalog: Catalog | undefined;
  if (!refresh) {
    const known = matchCourses(await cachedCourses(), courseId);
    if (known.length > 1) {
      throw new Error('课程代码对应多个学期，请使用课程 ID。');
    }
    if (known.length === 1) {
      catalog = await cachedCatalog(known[0].id);
    } else if (/^_\d+_\d+$/.test(courseId)) {
      catalog = await cachedCatalog(courseId);
    }
  }

  const needScan = refresh || !catalog;
  const probedByUrl = new Map<string, ProbedFileMetadata>();
  const extraWarnings: string[] = [];

  if (needScan || shouldProbe) {
    const b = await Blackboard.open();
    try {
      if (needScan) {
        const course = await resolveCourse(b, courseId);
        catalog = await b.scan(course);
      }
      if (shouldProbe && catalog) {
        const target = catalog.resources.find(r => r.id === resourceId);
        if (target) {
          const urlsToProbe = new Set<string>();
          if (target.kind === 'file') {
            urlsToProbe.add(target.downloadUrl || target.url);
          }
          for (const child of catalog.resources) {
            if (child.parentId === target.id && child.kind === 'file') {
              urlsToProbe.add(child.downloadUrl || child.url);
            }
          }
          for (const fileUrl of urlsToProbe) {
            try {
              probedByUrl.set(fileUrl, await b.probeFile(fileUrl));
            } catch (error) {
              if (error instanceof LoginRequired) {
                throw error;
              }
              extraWarnings.push(`探测文件元数据失败（${ (error as Error).message }）`);
            }
          }
        }
      }
    } finally {
      await b.close();
    }
  }

  if (!catalog) {
    throw new Error('没有该课程的资源缓存，请使用 refresh=true。');
  }

  const resource = catalog.resources.find(r => r.id === resourceId);
  if (!resource) {
    throw new Error(
      catalog.warnings.length
        ? 'Content 扫描不完整，暂时无法确认该资源。'
        : '未找到资源，请刷新 list_resources。',
    );
  }

  const baseResourceRef = resourceReference(resource, catalog.course.url, catalog.resources);
  const resourceFileUrl = resource.kind === 'file' ? resource.downloadUrl || resource.url : '';
  const enrichedResource = applyProbedMetadata(
    baseResourceRef,
    resourceFileUrl ? probedByUrl.get(resourceFileUrl) : undefined,
  );

  if (Array.isArray(enrichedResource.attachments) && probedByUrl.size > 0) {
    enrichedResource.attachments = enrichedResource.attachments.map(att =>
      att.kind === 'file' ? applyProbedMetadata(att, probedByUrl.get(att.url)) : att,
    );
  }

  const children = catalog.resources
    .filter(r => r.parentId === resource.id)
    .map(({ body: _body, ...child }) => {
      const ref = resourceReference(child, catalog!.course.url, catalog!.resources);
      const childUrl = child.kind === 'file' ? child.downloadUrl || child.url : '';
      return applyProbedMetadata(ref, childUrl ? probedByUrl.get(childUrl) : undefined);
    });

  const combinedWarnings = [...catalog.warnings, ...extraWarnings];

  return {
    course: catalog.course,
    resource: enrichedResource,
    children,
    sourceUrl: resource.url,
    fetchedAt: catalog.scannedAt,
    cached: !needScan,
    complete: combinedWarnings.length === 0,
    warnings: combinedWarnings,
    note: 'body 是 Content 条目的完整文字。文件返回引用；作业提交页详情使用 objectRef 中的 get_assignment。',
  };
}

export async function configureDownloads(
  root?: string,
  courseId?: string,
  directory?: string,
): Promise<import('./types.js').Config> {
  const cfgPath = path.join(getDataDir(), 'config.json');
  const existingDisk = await readJson<Record<string, unknown> | undefined>(cfgPath, undefined);
  const cfg = await config();
  if (root) {
    if (!path.isAbsolute(root)) {
      throw new Error('下载根目录必须是绝对路径');
    }
    cfg.downloadRoot = path.resolve(root);
  }
  if (courseId || directory) {
    if (!courseId || !directory || !path.isAbsolute(directory)) {
      throw new Error('课程映射需要 course_id 和绝对路径 directory');
    }
    cfg.courseDirectories[courseId] = path.resolve(directory);
  }
  const publicConfig: import('./types.js').Config = {
    baseUrl: cfg.baseUrl,
    downloadRoot: cfg.downloadRoot,
    courseDirectories: cfg.courseDirectories,
    browserChannel: cfg.browserChannel,
  };
  await writeJson(cfgPath, {
    ...(existingDisk ?? {}),
    ...publicConfig,
  });
  return publicConfig;
}
