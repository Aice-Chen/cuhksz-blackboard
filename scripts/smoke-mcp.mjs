import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
const entry=path.resolve(process.argv[2] || 'plugins/cuhksz-blackboard/dist/main.mjs');
const client=new Client({name:'bb-smoke-test',version:'1.0.0'});
const transport=new StdioClientTransport({command:process.execPath,args:[entry,'mcp'],stderr:'pipe'});
await client.connect(transport);
let jobId;
try {
  const tools=await client.listTools();console.log(JSON.stringify({tools:tools.tools.map(t=>t.name)}));
  const result=await client.callTool({name:'list_courses',arguments:{refresh:true}});
  if(result.isError) throw new Error(JSON.stringify(result.content));
  console.log(JSON.stringify({courseCount:result.structuredContent.courses.length}));
  const resources=await client.callTool({name:'list_resources',arguments:{course_id:'CIE6053',refresh:true,limit:3}});
  if(resources.isError)throw new Error(JSON.stringify(resources.content));
  console.log(JSON.stringify({resourceCount:resources.structuredContent.total,nextOffset:resources.structuredContent.nextOffset}));
  if(process.argv.includes('--download-probe')) {
    const full=await client.callTool({name:'list_resources',arguments:{course_id:'CIE6053',refresh:false,limit:200}});
    const probe=full.structuredContent.resources.find(r=>r.kind==='file' && r.name==='Course outline');
    if(!probe)throw new Error('No known small probe file; skipped download test.');
    const job=await client.callTool({name:'download_resource',arguments:{course_id:'CIE6053',resource_id:probe.id}});
    if(job.isError)throw new Error(JSON.stringify(job.content));jobId=job.structuredContent.id;
  }
} finally {await client.close();}
if(jobId) {
  // A fresh MCP process must be able to observe a job after the launching process exits.
  const observer=new Client({name:'bb-smoke-observer',version:'1.0.0'});
  await observer.connect(new StdioClientTransport({command:process.execPath,args:[entry,'mcp'],stderr:'pipe'}));
  try {
    for(let i=0;i<30;i++) {
      await new Promise(r=>setTimeout(r,1000));
      const result=await observer.callTool({name:'get_download_status',arguments:{job_id:jobId}});
      if(result.isError)throw new Error(JSON.stringify(result.content));
      const job=result.structuredContent;
      if(['completed','partial','failed'].includes(job.status)) {
        console.log(JSON.stringify({jobId,status:job.status,counts:job.counts}));
        if(job.status!=='completed')throw new Error(JSON.stringify(job));
        break;
      }
      if(i===29)throw new Error('Background download did not complete within 30 seconds.');
    }
  }finally{await observer.close();}
}
