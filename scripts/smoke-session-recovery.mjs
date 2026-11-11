import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { request } from 'playwright';
import { config } from '../src/store.ts';
import { stateFile, restoreWithHttp, saveSession, verifySession, relevantState } from '../src/session.ts';
import { errorMessage } from '../src/errors.ts';
const cfg = await config();
const baseline = JSON.parse(await fs.readFile(stateFile, 'utf8'));
// Remove BB cookies only from an in-memory copy. Preserve the real saved state on failure.
const host = new URL(cfg.baseUrl).hostname;
const expiredCopy = {...baseline,cookies:baseline.cookies.filter(c=>c.domain.replace(/^\./,'')!==host)};
try {
  const result = await restoreWithHttp(cfg.baseUrl, expiredCopy);
  assert.equal(result.authenticated, true, result.message);
  assert.ok(result.state);
  await saveSession(baseline, result.state, cfg.baseUrl, { renewed: true });
  const http = await request.newContext({storageState:stateFile});
  try { assert.equal((await verifySession(http,cfg.baseUrl)).authenticated,true); }
  finally {await http.dispose();}
  console.log(JSON.stringify({httpSsoRecovery:'passed',freshRequestContext:'passed',cookiesKept:relevantState(result.state,cfg.baseUrl).cookies.length}));
} catch(e) {console.error(errorMessage(e));process.exitCode=1;}
