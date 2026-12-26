import { serve } from './mcp.js';
import { startHttpServer } from './server.js';
import { authStatus, beginLogin, loginProgress, loginWorker } from './auth.js';
import { configureDownloads, getResource, listCourses, listResources } from './api.js';
import { getAssignment, listCourseEntries, listTodo } from './course-readers.js';
import { getAnnouncement, listAnnouncements } from './announcements.js';
import { listGrades } from './grades.js';
import { listCalendar } from './calendar.js';
import { readRemoteFileContent } from './remote-files.js';
import { pushLocalSession } from './push-session.js';
import { getJob, recentJobs, runJob, startJob } from './jobs.js';
import { errorMessage } from './errors.js';

const VALUE_FLAGS = new Set([
  '--start',
  '--end',
  '--limit',
  '--offset',
  '--page',
  '--page-start',
  '--page-end',
  '--max-chars',
  '--entry',
  '--attachment',
  '--ref',
  '--url',
  '--token',
  '--host',
  '--port',
  '--term',
]);

const BOOLEAN_FLAGS = new Set([
  '--cached',
  '--refresh',
  '--wait',
  '--no-recover',
  '--only-available',
  '--all',
  '--probe',
]);

interface ParsedCliArgs {
  positional: string[];
  flags: Set<string>;
  values: Map<string, string>;
}

function parseCliArgs(rawArgs: readonly string[]): ParsedCliArgs {
  const positional: string[] = [];
  const flags = new Set<string>();
  const values = new Map<string, string>();

  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i];
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }

    const eqIndex = token.indexOf('=');
    if (eqIndex > 0) {
      const name = token.slice(0, eqIndex);
      const val = token.slice(eqIndex + 1);
      if (BOOLEAN_FLAGS.has(name)) {
        if (val !== 'false' && val !== '0') {
          flags.add(name);
        }
      } else if (VALUE_FLAGS.has(name)) {
        values.set(name, val);
      } else {
        throw new Error(`未知命令行选项：${name}`);
      }
      continue;
    }

    if (BOOLEAN_FLAGS.has(token)) {
      flags.add(token);
      continue;
    }

    if (VALUE_FLAGS.has(token)) {
      const next = rawArgs[i + 1];
      if (next === undefined) {
        throw new Error(`选项 ${token} 缺少参数值。`);
      }
      values.set(token, next);
      i++;
      continue;
    }

    throw new Error(`未知命令行选项：${token}`);
  }

  return { positional, flags, values };
}

function parseOptionalInt(raw: string | undefined, label: string): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^-?\d+$/.test(raw.trim())) {
    throw new Error(`${label} 必须是整数：${raw}`);
  }
  return Number.parseInt(raw.trim(), 10);
}

function parsePageRange(
  pageSpec: string | undefined,
  explicitStart: string | undefined,
  explicitEnd: string | undefined,
): { pageStart?: number; pageEnd?: number } {
  let pageStart = parseOptionalInt(explicitStart, '--page-start');
  let pageEnd = parseOptionalInt(explicitEnd, '--page-end');

  if (pageSpec !== undefined) {
    const trimmed = pageSpec.trim();
    const rangeMatch = trimmed.match(/^(\d+)\s*(?:-|\.\.|:)\s*(\d+)$/);
    if (rangeMatch) {
      pageStart = Number.parseInt(rangeMatch[1], 10);
      pageEnd = Number.parseInt(rangeMatch[2], 10);
    } else if (/^\d+$/.test(trimmed)) {
      const single = Number.parseInt(trimmed, 10);
      pageStart = single;
      pageEnd = single;
    } else {
      throw new Error(`无效的 --page 参数格式（示例：--page 2 或 --page 1-5）：${pageSpec}`);
    }
  }

  return { pageStart, pageEnd };
}

export const CLI_USAGE = [
  'login',
  'login-progress',
  'status [--no-recover]',
  'push-session [--url URL] [--token TOKEN]',
  'courses [--cached] [--only-available] [--term TERM]',
  'entries <COURSE>',
  'announcements [COURSE_ID [OFFSET [LIMIT]]] [--only-available]',
  'announcement [COURSE_ID] <ANNOUNCEMENT_ID>',
  'resources <COURSE> [--cached]',
  'resource <COURSE> <RESOURCE_ID> [--cached] [--probe]',
  'read-file (<COURSE> <RESOURCE_ID> | --ref <ATTACHMENT_REF>) [--attachment N] [--page N|A-B] [--offset N] [--max-chars N] [--entry PATH]',
  'todo [COURSE] [--offset N] [--limit N] [--only-available]',
  'assignment <COURSE> <ASSIGNMENT_ID>',
  'grades <COURSE>',
  'calendar [COURSE] [--start ISO] [--end ISO] [--limit N]',
  'download <COURSE> [RESOURCE_ID] [--wait]',
  'sync-all [--wait] [--all]',
  'job [JOB_ID]',
  'set-root <ABSOLUTE_PATH>',
  'map-course <COURSE_ID> <ABSOLUTE_PATH>',
  'config',
  'mcp',
  'serve-http [--host HOST] [--port PORT]',
];

async function main(): Promise<void> {
  const [cmd = 'help', ...rawArgs] = process.argv.slice(2);

  switch (cmd) {
    case 'mcp': {
      await serve();
      return;
    }
    case 'serve-http': {
      const { values } = parseCliArgs(rawArgs);
      const running = await startHttpServer({
        host: values.get('--host'),
        port: parseOptionalInt(values.get('--port'), '--port'),
      });
      console.log(
        JSON.stringify({
          event: 'server_started',
          host: running.host,
          port: running.port,
          baseUrl: running.baseUrl,
        }),
      );
      return;
    }
    case '_login': {
      await loginWorker();
      return;
    }
    case '_worker': {
      await runJob(rawArgs[0]);
      return;
    }
  }

  const { positional, flags, values } = parseCliArgs(rawArgs);
  let result: any;

  switch (cmd) {
    case 'status': {
      result = await authStatus({ recover: !flags.has('--no-recover') });
      break;
    }
    case 'login': {
      result = await beginLogin();
      break;
    }
    case 'login-progress': {
      result = await loginProgress();
      break;
    }
    case 'push-session': {
      result = await pushLocalSession({
        serverUrl: values.get('--url') ?? positional[0],
        token: values.get('--token'),
      });
      break;
    }
    case 'courses': {
      result = await listCourses(!flags.has('--cached'), {
        onlyAvailable: flags.has('--only-available'),
        term: values.get('--term'),
      });
      break;
    }
    case 'entries': {
      result = await listCourseEntries(positional[0]);
      break;
    }
    case 'announcements': {
      const offset =
        parseOptionalInt(values.get('--offset'), '--offset') ??
        (positional[1] !== undefined ? Number(positional[1]) : 0);
      const limit =
        parseOptionalInt(values.get('--limit'), '--limit') ??
        (positional[2] !== undefined ? Number(positional[2]) : 50);
      result = await listAnnouncements(positional[0], offset, limit, {
        onlyAvailable: flags.has('--only-available'),
      });
      break;
    }
    case 'announcement': {
      if (positional.length === 1) {
        result = await getAnnouncement(undefined, positional[0]);
      } else {
        result = await getAnnouncement(positional[0], positional[1]);
      }
      break;
    }
    case 'resources': {
      result = await listResources(
        positional[0],
        !flags.has('--cached'),
        undefined,
        0,
        10_000,
      );
      break;
    }
    case 'resource': {
      result = await getResource(
        positional[0],
        positional[1],
        !flags.has('--cached'),
        { probe: flags.has('--probe') },
      );
      break;
    }
    case 'read-file': {
      const { pageStart, pageEnd } = parsePageRange(
        values.get('--page'),
        values.get('--page-start'),
        values.get('--page-end'),
      );
      result = await readRemoteFileContent({
        courseId: positional[0],
        resourceId: positional[1],
        attachmentRef: values.get('--ref'),
        attachmentIndex: parseOptionalInt(values.get('--attachment'), '--attachment'),
        pageStart,
        pageEnd,
        offset: parseOptionalInt(values.get('--offset'), '--offset'),
        maxChars: parseOptionalInt(values.get('--max-chars'), '--max-chars'),
        archiveEntry: values.get('--entry'),
        refresh: flags.has('--refresh'),
      });
      break;
    }
    case 'todo': {
      const offset = parseOptionalInt(values.get('--offset'), '--offset') ?? 0;
      const limit = parseOptionalInt(values.get('--limit'), '--limit') ?? 100;
      result = await listTodo(positional[0], offset, limit, {
        onlyAvailable: flags.has('--only-available'),
      });
      break;
    }
    case 'assignment': {
      result = await getAssignment(positional[0], positional[1]);
      break;
    }
    case 'grades': {
      result = await listGrades(positional[0]);
      break;
    }
    case 'calendar': {
      result = await listCalendar({
        courseId: positional[0],
        start: values.get('--start'),
        end: values.get('--end'),
        offset: parseOptionalInt(values.get('--offset'), '--offset'),
        limit: parseOptionalInt(values.get('--limit'), '--limit'),
      });
      break;
    }
    case 'download': {
      result = await startJob(
        [positional[0]],
        positional[1] ? [positional[1]] : undefined,
        !flags.has('--wait'),
      );
      break;
    }
    case 'sync-all': {
      const { courses } = await listCourses(true, {
        onlyAvailable: !flags.has('--all'),
      });
      result = await startJob(
        courses.map(c => c.id),
        undefined,
        !flags.has('--wait'),
      );
      break;
    }
    case 'job': {
      result = positional[0] ? await getJob(positional[0]) : { jobs: await recentJobs() };
      break;
    }
    case 'config': {
      result = await configureDownloads();
      break;
    }
    case 'set-root': {
      result = await configureDownloads(positional[0]);
      break;
    }
    case 'map-course': {
      result = await configureDownloads(undefined, positional[0], positional[1]);
      break;
    }
    default: {
      result = { usage: CLI_USAGE };
      break;
    }
  }

  console.log(JSON.stringify(result, null, 2));
  if (
    result?.status === 'failed' ||
    result?.status === 'partial' ||
    result?.complete === false ||
    result?.ok === false
  ) {
    process.exitCode = 1;
  }
}

main().catch(error => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
