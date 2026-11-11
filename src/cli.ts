import { serve } from './mcp.js';
import { authStatus, beginLogin, finishLogin, loginWorker, loginProgress } from './auth.js';
import { listCourses, listResources, getResource, configureDownloads } from './api.js';
import { listCourseEntries, listTodo, getAssignment } from './course-readers.js';
import { startJob, getJob, recentJobs, runJob } from './jobs.js';
import { listAnnouncements, getAnnouncement } from './announcements.js';
import { errorMessage } from './errors.js';

async function main() {
  const [cmd='help', ...args] = process.argv.slice(2); let result: any;
  switch(cmd) {
    case 'mcp': await serve(); return;
    case '_login': await loginWorker(); return;
    case '_worker': await runJob(args[0]); return;
    case 'status': result=await authStatus(); break;
    case 'login': result=await beginLogin(); break;
    case 'login-progress': result=await loginProgress(); break;
    case 'finish-login': result=await finishLogin(); break;
    case 'courses': result=await listCourses(!args.includes('--cached')); break;
    case 'announcements': result=await listAnnouncements(args[0], Number(args[1] ?? 0), Number(args[2] ?? 50)); break;
    case 'announcement': result=await getAnnouncement(args[0], args[1]); break;
    case 'resources': result=await listResources(args[0],!args.includes('--cached'),undefined,0,10000); break;
    case 'entries': result=await listCourseEntries(args[0]); break;
    case 'resource': result=await getResource(args[0],args[1],!args.includes('--cached')); break;
    case 'todo': result=await listTodo(args[0]); break;
    case 'assignment': result=await getAssignment(args[0],args[1]); break;
    case 'download': result=await startJob([args[0]],args[1] && !args[1].startsWith('--') ? [args[1]] : undefined,!args.includes('--wait')); break;
    case 'sync-all': result=await startJob((await listCourses()).courses.map(c=>c.id),undefined,!args.includes('--wait')); break;
    case 'job': result=args[0] ? await getJob(args[0]) : {jobs:await recentJobs()}; break;
    case 'config': result=await configureDownloads(); break;
    case 'set-root': result=await configureDownloads(args[0]); break;
    case 'map-course': result=await configureDownloads(undefined,args[0],args[1]); break;
    default: result={ usage: ['login', 'login-progress', 'status', 'courses [--cached]', 'entries COURSE', 'announcements [COURSE_ID [OFFSET [LIMIT]]]', 'announcement COURSE_ID ANNOUNCEMENT_ID', 'resources COURSE [--cached]', 'resource COURSE RESOURCE_ID [--cached]', 'todo [COURSE]', 'assignment COURSE ASSIGNMENT_ID', 'download COURSE [RESOURCE_ID] [--wait]', 'sync-all [--wait]', 'job [JOB_ID]', 'set-root ABSOLUTE_PATH', 'map-course COURSE_ID ABSOLUTE_PATH', 'config', 'mcp'] };
  }
  console.log(JSON.stringify(result,null,2));
  if (result?.status === 'failed' || result?.status === 'partial' || result?.complete === false) process.exitCode=1;
}
main().catch(error=>{console.error(errorMessage(error));process.exitCode=1;});
