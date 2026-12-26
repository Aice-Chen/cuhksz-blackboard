import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Blackboard, cachedCatalog, cachedCourses, findCourse } from './blackboard.js';
import { matchCourses } from './api.js';
import { bootId, getDataDir, isOwnerAlive, lock, readJson, writeJson } from './store.js';
import { courseDirectory, downloadOne, ensureDirectory, selectedResources } from './download.js';
import { launchWorker } from './processes.js';
import { LoginRequired, type Catalog, type Course, type Job } from './types.js';
import { forEachConcurrent, withSerial } from './concurrency.js';
import { errorMessage } from './errors.js';

export const DOWNLOAD_CONCURRENCY = 4;
export const JOB_HISTORY_LIMIT = 5;

export interface JobRunOptions {
  signal?: AbortSignal;
}

const inProcessControllers = new Map<string, AbortController>();
const inProcessPromises = new Map<string, Promise<void>>();

export function shouldRunJobsInProcess(): boolean {
  return process.env.BB_RUNTIME_MODE === 'server' || process.env.BB_IN_PROCESS_JOBS === '1';
}

function jobFile(id: string): string {
  if (!/^[0-9a-f-]{36}$/.test(id)) {
    throw new Error('无效的任务 ID');
  }
  return path.join(getDataDir(), 'jobs', `${id}.json`);
}

function abortErrorFromSignal(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  if (typeof signal.reason === 'string' && signal.reason.trim()) {
    return new Error(signal.reason);
  }
  return new Error('下载任务已中止。');
}

function enqueueInProcessJob(id: string, externalSignal?: AbortSignal): void {
  const controller = new AbortController();
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener(
        'abort',
        () => controller.abort(externalSignal.reason),
        { once: true },
      );
    }
  }
  inProcessControllers.set(id, controller);

  const task = withSerial('in-process-job-queue', async () => {
    if (controller.signal.aborted) {
      const job = await readJson<Job | undefined>(jobFile(id), undefined);
      if (job && (job.status === 'queued' || job.status === 'running')) {
        job.status = 'failed';
        job.error = abortErrorFromSignal(controller.signal).message;
        job.finishedAt = new Date().toISOString();
        await writeJson(jobFile(id), job);
      }
      return;
    }
    await runJob(id, { signal: controller.signal });
  })
    .catch(() => {})
    .finally(() => {
      inProcessControllers.delete(id);
      inProcessPromises.delete(id);
    });

  inProcessPromises.set(id, task);
}

export async function startJob(
  courseIds: string[],
  resourceIds?: string[],
  background = true,
  options: JobRunOptions = {},
): Promise<Job> {
  if (!courseIds.length) {
    throw new Error('请选择至少一门课程');
  }

  const job: Job = {
    id: crypto.randomUUID(),
    status: 'queued',
    startedAt: new Date().toISOString(),
    courseIds: [...new Set(courseIds)],
    resourceIds,
    results: [],
    warnings: [],
    bootId,
  };
  await writeJson(jobFile(job.id), job);

  if (background) {
    if (shouldRunJobsInProcess()) {
      enqueueInProcessJob(job.id, options.signal);
    } else {
      try {
        await launchWorker('_worker', [job.id]);
      } catch (error) {
        job.status = 'failed';
        job.error = errorMessage(error);
        job.finishedAt = new Date().toISOString();
        await writeJson(jobFile(job.id), job);
      }
    }
  } else {
    await runJob(job.id, options);
  }

  return getJob(job.id);
}

export async function cancelJob(id: string, reason = '下载任务已中止。'): Promise<Job> {
  const controller = inProcessControllers.get(id);
  if (controller) {
    controller.abort(new Error(reason));
  }
  const tracked = inProcessPromises.get(id);
  if (tracked) {
    await tracked;
  }
  return getJob(id);
}

export function abortAllInProcessJobs(reason = '服务正在关闭，下载任务已中止。'): void {
  const err = new Error(reason);
  for (const controller of inProcessControllers.values()) {
    controller.abort(err);
  }
}

export async function waitForInProcessJobs(): Promise<void> {
  await Promise.allSettled([...inProcessPromises.values()]);
}

export async function waitForJob(id: string, timeoutMs = 60_000): Promise<Job> {
  const tracked = inProcessPromises.get(id);
  if (tracked) {
    await Promise.race([
      tracked,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('等待下载任务完成超时。')), timeoutMs),
      ),
    ]);
    return getJob(id);
  }

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = await getJob(id);
    if (['completed', 'partial', 'failed'].includes(job.status)) {
      return job;
    }
    if (Date.now() >= deadline) {
      throw new Error('等待下载任务完成超时。');
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

export async function getJob(id: string): Promise<Job> {
  const file = jobFile(id);
  const job = await readJson<Job | undefined>(file, undefined);
  if (!job) {
    throw new Error('找不到下载任务');
  }

  const isTrackedInMemory = inProcessPromises.has(id);
  if (job.status === 'queued' && !isTrackedInMemory) {
    const abandonedInServer =
      process.env.BB_RUNTIME_MODE === 'server' && job.bootId !== bootId;
    const timedOut = Date.now() - Date.parse(job.startedAt) > 120_000;
    if (abandonedInServer || timedOut) {
      job.status = 'failed';
      job.error = '后台进程未能启动或实例已重启，请重新发起任务。';
      job.finishedAt = job.finishedAt || new Date().toISOString();
      await writeJson(file, job);
    }
  }

  if (job.status === 'running' && !isTrackedInMemory && job.pid) {
    if (!isOwnerAlive(job.pid, job.bootId)) {
      job.status = 'failed';
      job.error = '执行进程已退出；重新发起增量同步可继续未完成项目。';
      job.finishedAt = job.finishedAt || new Date().toISOString();
      await writeJson(file, job);
    }
  }

  return job;
}

export async function recentJobs() {
  const jobsDir = path.join(getDataDir(), 'jobs');
  const files = await fs.readdir(jobsDir).catch(() => [] as string[]);
  const jobs = await Promise.all(
    files
      .filter(name => /^[0-9a-f-]{36}\.json$/.test(name))
      .map(name => getJob(name.slice(0, -5))),
  );
  return jobs
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 20)
    .map(({ results, ...rest }) => ({
      ...rest,
      counts: countResults(results),
    }));
}

export function countResults(results: Job['results']): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const r of results) {
    counts[r.status] = (counts[r.status] || 0) + 1;
  }
  return counts;
}

export async function pruneJobs(): Promise<{ removed: number; retainedFinished: number }> {
  const directory = path.join(getDataDir(), 'jobs');
  await fs.mkdir(directory, { recursive: true });
  const finished: { file: string; date: string }[] = [];

  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[0-9a-f-]{36}\.json$/.test(entry.name)) {
      continue;
    }
    const file = path.join(directory, entry.name);
    const job = await readJson<Job | undefined>(file, undefined);
    if (job && ['completed', 'partial', 'failed'].includes(job.status)) {
      finished.push({ file, date: job.finishedAt || job.startedAt });
    }
  }

  finished.sort((a, b) => b.date.localeCompare(a.date));
  let removed = 0;
  for (const old of finished.slice(JOB_HISTORY_LIMIT)) {
    try {
      await fs.unlink(old.file);
      removed++;
    } catch (error: any) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  return {
    removed,
    retainedFinished: Math.min(finished.length, JOB_HISTORY_LIMIT),
  };
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    await new Promise(resolve => setTimeout(resolve, ms));
    return;
  }
  if (signal.aborted) {
    throw abortErrorFromSignal(signal);
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortErrorFromSignal(signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export const CATALOG_REUSE_MAX_AGE_MS = 5 * 60 * 1000;

export function canReuseCatalogForTargets(
  cached: Catalog | undefined,
  resourceIds: readonly string[],
  maxAgeMs = CATALOG_REUSE_MAX_AGE_MS,
): cached is Catalog {
  if (!cached || resourceIds.length === 0 || cached.warnings.length > 0) {
    return false;
  }

  let hasPageTarget = false;
  for (const rid of resourceIds) {
    const target = cached.resources.find(r => r.id === rid);
    if (!target) {
      return false;
    }
    // Downloading a folder must always perform a live scan so newly uploaded descendants
    // or previously unvisited subfolders are never missed.
    if (target.kind === 'folder') {
      return false;
    }
    if (target.kind === 'page') {
      hasPageTarget = true;
    }
  }

  if (hasPageTarget) {
    const scannedMs = Date.parse(cached.scannedAt);
    if (Number.isNaN(scannedMs)) {
      return false;
    }
    const ageMs = Date.now() - scannedMs;
    if (ageMs > maxAgeMs || ageMs < -60_000) {
      return false;
    }
  }

  return true;
}

async function resolveCourseAndCatalogForJob(
  client: Blackboard,
  courseId: string,
  resourceIds?: string[],
): Promise<{ course: Course; catalog: Catalog }> {
  if (resourceIds && resourceIds.length > 0) {
    const known = matchCourses(await cachedCourses(), courseId);
    if (known.length > 1) {
      throw new Error('课程代码对应多个学期，请使用课程 ID。');
    }
    const candidateId =
      known.length === 1
        ? known[0].id
        : /^_\d+_\d+$/.test(courseId)
          ? courseId
          : undefined;
    if (candidateId) {
      const cached = await cachedCatalog(candidateId);
      if (canReuseCatalogForTargets(cached, resourceIds)) {
        return { course: cached.course, catalog: cached };
      }
    }

    const course = await findCourse(client, courseId);
    if (course.id !== candidateId) {
      const cachedById = await cachedCatalog(course.id);
      if (canReuseCatalogForTargets(cachedById, resourceIds)) {
        return { course, catalog: cachedById };
      }
    }
    return { course, catalog: await client.scan(course) };
  }

  const course = await findCourse(client, courseId);
  return { course, catalog: await client.scan(course) };
}

export async function runJob(id: string, options: JobRunOptions = {}): Promise<void> {
  const file = jobFile(id);
  const job = await getJob(id);
  let release: (() => Promise<void>) | undefined;
  let client: Blackboard | undefined;

  try {
    if (options.signal?.aborted) {
      throw abortErrorFromSignal(options.signal);
    }

    release = await lock('download');
    client = await Blackboard.open();
    job.status = 'running';
    job.pid = process.pid;
    job.bootId = bootId;
    job.concurrency = DOWNLOAD_CONCURRENCY;
    await writeJson(file, job);

    for (const courseId of job.courseIds) {
      if (options.signal?.aborted) {
        throw abortErrorFromSignal(options.signal);
      }

      try {
        const { course, catalog } = await resolveCourseAndCatalogForJob(
          client,
          courseId,
          job.resourceIds,
        );
        job.warnings.push(...catalog.warnings.map(w => `${course.code}: ${w}`));
        const root = await courseDirectory(course);
        await ensureDirectory(root, root);

        await forEachConcurrent(
          selectedResources(catalog, job.resourceIds),
          DOWNLOAD_CONCURRENCY,
          async resource => {
            if (options.signal?.aborted) {
              throw abortErrorFromSignal(options.signal);
            }
            try {
              let result;
              for (let attempt = 0; attempt < 3; attempt++) {
                try {
                  result = await downloadOne(client!, resource, catalog, {
                    signal: options.signal,
                  });
                  break;
                } catch (error) {
                  if (
                    error instanceof LoginRequired ||
                    options.signal?.aborted ||
                    attempt === 2
                  ) {
                    throw error;
                  }
                  await sleepWithAbort(1_000 * (attempt + 1), options.signal);
                }
              }
              job.results.push(result!);
            } catch (error) {
              if (options.signal?.aborted) {
                throw abortErrorFromSignal(options.signal);
              }
              job.results.push({
                id: resource.id,
                name: resource.name,
                status: 'failed',
                message: errorMessage(error),
              });
              if (error instanceof LoginRequired) {
                throw error;
              }
            } finally {
              await withSerial(`job:${id}`, () => writeJson(file, job));
            }
          },
          { signal: options.signal },
        );
      } catch (error) {
        if (error instanceof LoginRequired || options.signal?.aborted) {
          throw error;
        }
        job.warnings.push(`${courseId}: ${errorMessage(error)}`);
      }
    }

    const hasIncomplete =
      job.warnings.length > 0 ||
      job.results.some(r => r.status === 'failed' || r.status === 'unsupported');
    job.status = hasIncomplete ? 'partial' : 'completed';
  } catch (error) {
    job.status = 'failed';
    job.error = errorMessage(error);
  } finally {
    try {
      await client?.close();
      job.finishedAt = new Date().toISOString();
      await writeJson(file, job);
      await pruneJobs().catch(error =>
        console.error('清理旧任务记录失败：', errorMessage(error)),
      );
    } finally {
      await release?.();
    }
  }
}
