import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { Blackboard, findCourse } from './blackboard.js';
import { dataDir, lock, readJson, writeJson } from './store.js';
import { courseDirectory, downloadOne, ensureDirectory, selectedResources } from './download.js';
import { launchWorker } from './processes.js';
import { LoginRequired, type Job } from './types.js';
import { forEachConcurrent, withSerial } from './concurrency.js';

export const DOWNLOAD_CONCURRENCY = 4;
export const JOB_HISTORY_LIMIT = 5;

const jobFile = (id: string) => {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('无效的任务 ID');
  return path.join(dataDir, 'jobs', id + '.json');
};
export async function startJob(courseIds: string[], resourceIds?: string[], background = true) {
  if (!courseIds.length) throw new Error('请选择至少一门课程');
  const job: Job = { id: crypto.randomUUID(), status: 'queued', startedAt: new Date().toISOString(), courseIds: [...new Set(courseIds)], resourceIds, results: [], warnings: [] };
  await writeJson(jobFile(job.id), job);
  if (background) {
    try { await launchWorker('_worker', [job.id]); }
    catch(error) { job.status='failed'; job.error=(error as Error).message; job.finishedAt=new Date().toISOString(); await writeJson(jobFile(job.id),job); }
  } else await runJob(job.id);
  return getJob(job.id);
}
export async function getJob(id: string): Promise<Job> {
  const job = await readJson<Job | undefined>(jobFile(id), undefined); if (!job) throw new Error('找不到下载任务');
  if (job.status === 'queued' && Date.now()-Date.parse(job.startedAt)>120000) {
    job.status='failed';job.error='后台进程未能启动，请重新发起任务。';await writeJson(jobFile(id),job);
  }
  if (job.status === 'running' && job.pid) {
    try { process.kill(job.pid, 0); } catch { job.status = 'failed'; job.error = '执行进程已退出；重新发起增量同步可继续未完成项目。'; await writeJson(jobFile(id), job); }
  }
  return job;
}
export async function recentJobs() {
  const files = await fs.readdir(path.join(dataDir, 'jobs')).catch(()=>[] as string[]);
  const jobs = await Promise.all(files.filter(x=>x.endsWith('.json')).map(x=>getJob(x.slice(0,-5))));
  return jobs.sort((a,b)=>b.startedAt.localeCompare(a.startedAt)).slice(0,20).map(({results,...j})=>({...j, counts: countResults(results)}));
}
export function countResults(results: Job['results']) { const counts: Record<string,number> = {}; for (const r of results) counts[r.status] = (counts[r.status]||0)+1; return counts; }
export async function pruneJobs() {
  const directory = path.join(dataDir, 'jobs');
  await ensureDirectory(dataDir, directory);
  const finished: { file: string; date: string }[] = [];
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !/^[0-9a-f-]{36}\.json$/.test(entry.name)) continue;
    const file = path.join(directory, entry.name);
    const job = await readJson<Job | undefined>(file, undefined);
    if (job && ['completed', 'partial', 'failed'].includes(job.status)) {
      finished.push({ file, date: job.finishedAt || job.startedAt });
    }
  }
  finished.sort((a, b) => b.date.localeCompare(a.date));
  let removed = 0;
  for (const old of finished.slice(JOB_HISTORY_LIMIT)) {
    try { await fs.unlink(old.file); removed++; }
    catch (error: any) { if (error.code !== 'ENOENT') throw error; }
  }
  return { removed, retainedFinished: Math.min(finished.length, JOB_HISTORY_LIMIT) };
}
export async function runJob(id: string): Promise<void> {
  const job = await getJob(id); let release: (()=>Promise<void>) | undefined; let client: Blackboard | undefined;
  try {
    release = await lock('download'); client = await Blackboard.open(); job.status = 'running'; job.pid = process.pid; job.concurrency = DOWNLOAD_CONCURRENCY; await writeJson(jobFile(id), job);
    for (const courseId of job.courseIds) {
      try {
        const course = await findCourse(client, courseId); const catalog = await client.scan(course);
        job.warnings.push(...catalog.warnings.map(w=>`${course.code}: ${w}`));
        const root = await courseDirectory(course); await ensureDirectory(root, root);
        await forEachConcurrent(selectedResources(catalog, job.resourceIds), DOWNLOAD_CONCURRENCY, async resource => {
          try {
            let result;
            for (let attempt=0;attempt<3;attempt++) {
              try { result = await downloadOne(client!, resource, catalog); break; }
              catch(e) { if (e instanceof LoginRequired || attempt === 2) throw e; await new Promise(r=>setTimeout(r,1000*(attempt+1))); }
            }
            job.results.push(result!);
          } catch(e) {
            job.results.push({ id: resource.id, name: resource.name, status: 'failed', message: (e as Error).message });
            if (e instanceof LoginRequired) throw e;
          } finally {
            await withSerial(`job:${id}`, () => writeJson(jobFile(id), job));
          }
        });
      } catch (error) {
        if (error instanceof LoginRequired) throw error;
        job.warnings.push(`${courseId}: ${(error as Error).message}`);
      }
    }
    job.status = job.warnings.length || job.results.some(r=>r.status === 'failed' || r.status === 'unsupported') ? 'partial' : 'completed';
  } catch(error) { job.status = 'failed'; job.error = (error as Error).message; }
  finally {
    try {
      await client?.close(); job.finishedAt = new Date().toISOString(); await writeJson(jobFile(id), job);
      await pruneJobs().catch(error => console.error('清理旧任务记录失败：', (error as Error).message));
    } finally { await release?.(); }
  }
}
