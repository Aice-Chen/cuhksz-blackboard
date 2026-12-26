import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import type { Catalog, Course, Resource, SessionState } from '../src/types.js';

const rootTemp = await fs.mkdtemp(path.join(os.tmpdir(), 'bb-http-store-test-'));
process.env.BB_SYNC_HOME = path.join(rootTemp, 'default-home');

const store = await import('../src/store.js');
const { CookieJar, CookieJarHttpClient, DEFAULT_USER_AGENT } = await import('../src/http.js');
const session = await import('../src/session.js');
const auth = await import('../src/auth.js');
const { Blackboard, catalogFile } = await import('../src/blackboard.js');
const { listResources } = await import('../src/api.js');
const downloads = await import('../src/download.js');
const jobs = await import('../src/jobs.js');

after(async () => {
  delete process.env.STORAGE_ENCRYPTION_SECRET;
  delete process.env.BB_RUNTIME_MODE;
  delete process.env.BB_IN_PROCESS_JOBS;
  delete process.env.BB_ALLOWED_DOWNLOAD_ROOTS;
  const resolved = path.resolve(rootTemp);
  assert.ok(resolved.startsWith(path.resolve(os.tmpdir()) + path.sep));
  await fs.rm(resolved, { recursive: true, force: true });
});

async function withEnv(
  overrides: Record<string, string | undefined>,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    previous.set(k, process.env[k]);
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  store.getDataDir();
  try {
    await fn();
  } finally {
    for (const [k, v] of previous) {
      if (v === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = v;
      }
    }
    store.getDataDir();
  }
}

test('CookieJar enforces RFC 6265 host-only vs .domain, path prefix, Secure flag, and Max-Age/Expires deletion', () => {
  const jar = new CookieJar({
    cookies: [
      {
        name: 'host_only',
        value: 'root',
        domain: 'bb.cuhk.edu.cn',
        path: '/',
        expires: -1,
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
      },
      {
        name: 'subdomain_shared',
        value: 'shared',
        domain: '.cuhk.edu.cn',
        path: '/webapps',
        expires: 0, // 0 is also treated as a session cookie
        httpOnly: true,
        secure: true,
        sameSite: 'None',
      },
      {
        name: 'already_expired',
        value: 'stale',
        domain: 'bb.cuhk.edu.cn',
        path: '/',
        expires: Math.floor(Date.now() / 1000) - 60,
        httpOnly: false,
        secure: false,
        sameSite: 'Lax',
      },
    ],
    origins: [{ origin: 'https://sts.cuhk.edu.cn', localStorage: [{ name: 'k', value: 'v' }] }],
  });

  // Host-only cookie must NOT leak to sibling subdomain sts.cuhk.edu.cn, while .cuhk.edu.cn matches on /webapps/sub
  assert.equal(
    jar.getCookieHeader('https://sts.cuhk.edu.cn/webapps/login'),
    'subdomain_shared=shared',
  );
  // Path prefix check: /webapps must NOT match /webapps2
  assert.equal(jar.getCookieHeader('https://sts.cuhk.edu.cn/webapps2'), '');
  // Secure cookies must NOT be sent over plain HTTP
  assert.equal(jar.getCookieHeader('http://bb.cuhk.edu.cn/webapps/portal'), '');
  // Longer path comes first on HTTPS match, expired cookie excluded
  assert.equal(
    jar.getCookieHeader('https://bb.cuhk.edu.cn/webapps/portal'),
    'subdomain_shared=shared; host_only=root',
  );

  // Reject cross-domain cookie injection and public-suffix Domain=edu.cn
  jar.setCookiesFromHeaders('https://bb.cuhk.edu.cn/webapps/portal', [
    'evil=1; Domain=other.edu.cn; Path=/',
    'tld_tossing=1; Domain=edu.cn; Path=/',
    'portal_tok=abc==; Path=/webapps/portal; Secure; HttpOnly',
  ]);
  assert.ok(!jar.getCookieHeader('https://other.edu.cn/').includes('evil'));
  assert.ok(!jar.getCookieHeader('https://sts.cuhk.edu.cn/').includes('tld_tossing'));
  assert.ok(jar.getCookieHeader('https://bb.cuhk.edu.cn/webapps/portal/page').includes('portal_tok=abc=='));

  // Delete host_only via Max-Age=0 and portal_tok via past Expires
  jar.setCookiesFromHeaders('https://bb.cuhk.edu.cn/webapps/portal', [
    'host_only=; Path=/; Max-Age=0; Secure',
    'portal_tok=deleted; Path=/webapps/portal; Expires=Thu, 01-Jan-1970 00:00:00 GMT; Secure',
  ]);
  assert.equal(
    jar.getCookieHeader('https://bb.cuhk.edu.cn/webapps/portal'),
    'subdomain_shared=shared',
  );
  assert.deepEqual(jar.toStorageState().origins, [
    { origin: 'https://sts.cuhk.edu.cn', localStorage: [{ name: 'k', value: 'v' }] },
  ]);

  // ADFS live renewal edge case: single response simultaneously sets MSISAuth on /adfs
  // and expires legacy MSISAuth on /adfs/ls (must isolate by path regardless of header order).
  for (const order of ['set-then-delete', 'delete-then-set'] as const) {
    const adfsJar = new CookieJar({
      cookies: [
        {
          name: 'MSISAuth',
          value: 'old-ls-cookie',
          domain: 'sts.cuhk.edu.cn',
          path: '/adfs/ls',
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: 'None',
        },
      ],
    });
    const setHeader = 'MSISAuth=new_adfs_val==; Path=/adfs; HttpOnly; Secure; SameSite=None';
    const deleteLsHeader =
      'MSISAuth=; Path=/adfs/ls; Expires=Thu, 01-Jan-1970 00:00:00 GMT; HttpOnly; Secure';
    const headers =
      order === 'set-then-delete' ? [setHeader, deleteLsHeader] : [deleteLsHeader, setHeader];

    adfsJar.setCookiesFromHeaders('https://sts.cuhk.edu.cn/adfs/oauth2/authorize', headers);
    assert.equal(
      adfsJar.getCookieHeader('https://sts.cuhk.edu.cn/adfs/oauth2/authorize'),
      'MSISAuth=new_adfs_val==',
      `MSISAuth on /adfs must survive in order ${order}`,
    );
    assert.equal(
      adfsJar.getCookieHeader('https://sts.cuhk.edu.cn/adfs/ls/'),
      'MSISAuth=new_adfs_val==',
      `/adfs/ls cookie was deleted while parent /adfs cookie still applies in order ${order}`,
    );
    assert.equal(
      adfsJar.toStorageState().cookies.filter(c => c.name === 'MSISAuth').length,
      1,
    );
    assert.equal(
      adfsJar.toStorageState().cookies.find(c => c.name === 'MSISAuth')?.path,
      '/adfs',
    );
  }
});

test('CookieJarHttpClient captures Set-Cookie across multi-hop 302 redirects, deletes expired cookies mid-chain, and isolates cross-origin cookies', async () => {
  const seenServerA: { path: string; cookie: string; ua: string }[] = [];
  const seenServerB: { path: string; cookie: string; auth: string }[] = [];

  let portA = 0;
  let portB = 0;

  const serverB = http.createServer((req, res) => {
    seenServerB.push({
      path: req.url || '',
      cookie: req.headers.cookie || '',
      auth: req.headers.authorization || '',
    });
    // Server B sets its own cookie and redirects back to Server A
    res.writeHead(302, {
      location: `http://127.0.0.1:${portA}/hop3`,
      'set-cookie': ['b_only=secretB; Path=/; HttpOnly'],
    });
    res.end();
  });

  const serverA = http.createServer((req, res) => {
    seenServerA.push({
      path: req.url || '',
      cookie: req.headers.cookie || '',
      ua: req.headers['user-agent'] || '',
    });
    if (req.url === '/hop1') {
      res.writeHead(302, {
        location: '/hop2',
        'set-cookie': [
          'step1=one; Path=/; HttpOnly',
          'ephemeral=temp; Path=/; HttpOnly',
        ],
      });
      res.end();
      return;
    }
    if (req.url === '/hop2') {
      // Hop 2 expires ephemeral via Max-Age=0, sets step2, and redirects cross-origin to localhost:portB
      res.writeHead(302, {
        location: `http://localhost:${portB}/sso`,
        'set-cookie': [
          'ephemeral=; Path=/; Max-Age=0',
          'step2=two; Path=/; HttpOnly',
        ],
      });
      res.end();
      return;
    }
    if (req.url === '/hop3') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'set-cookie': 'final_cookie=done; Path=/',
      });
      res.end(JSON.stringify({ cookiesAtEnd: req.headers.cookie || '' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(r => serverA.listen(0, '127.0.0.1', r));
  await new Promise<void>(r => serverB.listen(0, 'localhost', r));
  portA = (serverA.address() as any).port;
  portB = (serverB.address() as any).port;

  try {
    const client = new CookieJarHttpClient();
    const res = await client.getJson<{ cookiesAtEnd: string }>(
      `http://127.0.0.1:${portA}/hop1`,
      { headers: { Authorization: 'Bearer local-only' } },
    );

    // Hop 2 received step1 and ephemeral from Hop 1's 302
    assert.ok(seenServerA[1].cookie.includes('step1=one'));
    assert.ok(seenServerA[1].cookie.includes('ephemeral=temp'));
    // Uniform desktop User-Agent on every hop
    assert.equal(seenServerA[0].ua, DEFAULT_USER_AGENT);
    assert.equal(seenServerA[2].ua, DEFAULT_USER_AGENT);

    // Cross-origin hop to localhost MUST NOT leak 127.0.0.1 cookies or Authorization header
    assert.equal(seenServerB[0].cookie, '');
    assert.equal(seenServerB[0].auth, '');

    // Hop 3 back on 127.0.0.1 has step1 and step2, ephemeral was deleted on Hop 2, and b_only (localhost) is NOT leaked
    assert.ok(res.data.cookiesAtEnd.includes('step1=one'));
    assert.ok(res.data.cookiesAtEnd.includes('step2=two'));
    assert.ok(!res.data.cookiesAtEnd.includes('ephemeral'));
    assert.ok(!res.data.cookiesAtEnd.includes('b_only'));

    const state = await client.storageState();
    const names = state.cookies.map(c => `${c.domain}:${c.name}`).sort();
    assert.deepEqual(names, [
      '127.0.0.1:final_cookie',
      '127.0.0.1:step1',
      '127.0.0.1:step2',
      'localhost:b_only',
    ]);
    await client.dispose();
  } finally {
    serverA.closeAllConnections();
    serverB.closeAllConnections();
    await Promise.all([
      new Promise<void>(r => serverA.close(() => r())),
      new Promise<void>(r => serverB.close(() => r())),
    ]);
  }
});

test('probeFileUrl resolves xid 302 + HEAD decoded fileName/size and falls back cleanly on 405 without downloading full body', async () => {
  let headCalls = 0;
  let fullBytesWritten = 0;
  const simulatedTotalSize = 52_428_800; // 50 MiB

  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');

    // Case 1: Standard Blackboard xid -> 302 Location with encoded UTF-8 filename -> HEAD 200
    if (u.pathname === '/bbcswebdav/pid-10-dt-content-rid-88_1/xid-88_1') {
      res.writeHead(302, {
        location: '/bbcswebdav/courses/CIE6053/Lec01_%E5%AF%BC%E8%AE%BA%20(1).pptx',
        'set-cookie': 'webdav_probe=ok; Path=/bbcswebdav',
      });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/courses/CIE6053/Lec01_%E5%AF%BC%E8%AE%BA%20(1).pptx') {
      assert.equal(req.method, 'HEAD');
      assert.ok((req.headers.cookie || '').includes('webdav_probe=ok'));
      headCalls++;
      res.writeHead(200, {
        'content-type':
          'application/vnd.openxmlformats-officedocument.presentationml.presentation; charset=UTF-8',
        'content-length': String(simulatedTotalSize),
        etag: '"pptx-etag-1"',
        'last-modified': 'Wed, 04 Nov 2026 08:00:00 GMT',
      });
      res.end();
      return;
    }

    // Case 2: Endpoint rejects HEAD with 405, supports Range: bytes=0-0 (206 Content-Range)
    if (u.pathname === '/bbcswebdav/xid-405-range') {
      if (req.method === 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(302, { location: '/bbcswebdav/files/Archive%20Data.zip' });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/files/Archive%20Data.zip') {
      if (req.method === 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      assert.equal(req.headers.range, 'bytes=0-0');
      res.writeHead(206, {
        'content-type': 'application/zip',
        'content-range': 'bytes 0-0/9876543',
        'content-length': '1',
        etag: '"zip-etag"',
      });
      fullBytesWritten += 1;
      res.end(Buffer.from('P'));
      return;
    }

    // Case 3: Endpoint rejects HEAD with 405 AND ignores Range on GET, streaming infinite chunked 200 without Content-Length
    if (u.pathname === '/bbcswebdav/files/ChunkedStream.pdf') {
      if (req.method === 'HEAD') {
        res.writeHead(405);
        res.end();
        return;
      }
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'transfer-encoding': 'chunked',
        etag: '"chunked-etag"',
      });
      res.write(Buffer.from('%PDF-chunk-0'));
      // Intentionally do not call res.end() — probeFileUrl must abort socket first without hanging on body.cancel()
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    const client = new CookieJarHttpClient();

    const meta1 = await client.probeFileUrl(
      `${baseUrl}/bbcswebdav/pid-10-dt-content-rid-88_1/xid-88_1`,
      { baseUrl },
    );
    assert.equal(meta1.redirected, true);
    assert.equal(meta1.fileName, 'Lec01_导论 (1).pptx');
    assert.equal(
      meta1.mimeType,
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    );
    assert.equal(meta1.sizeBytes, simulatedTotalSize);
    assert.equal(meta1.etag, '"pptx-etag-1"');
    assert.equal(meta1.lastModified, 'Wed, 04 Nov 2026 08:00:00 GMT');
    assert.equal(headCalls, 1);

    const meta2 = await client.probeFileUrl(`${baseUrl}/bbcswebdav/xid-405-range`, {
      baseUrl,
    });
    assert.equal(meta2.redirected, true);
    assert.equal(meta2.fileName, 'Archive Data.zip');
    assert.equal(meta2.mimeType, 'application/zip');
    assert.equal(meta2.sizeBytes, 9_876_543);
    assert.equal(meta2.etag, '"zip-etag"');
    assert.equal(fullBytesWritten, 1);

    const meta3 = await client.probeFileUrl(`${baseUrl}/bbcswebdav/files/ChunkedStream.pdf`, {
      baseUrl,
      timeout: 3_000,
    });
    assert.equal(meta3.redirected, false);
    assert.equal(meta3.fileName, 'ChunkedStream.pdf');
    assert.equal(meta3.mimeType, 'application/pdf');
    assert.equal(meta3.sizeBytes, null);
    assert.equal(meta3.etag, '"chunked-etag"');

    await client.dispose();
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
  }
});

test('STORAGE_ENCRYPTION_SECRET supports AES-256-GCM encrypted storage, plaintext smooth migration, and default plaintext compatibility', async () => {
  const encHome = path.join(rootTemp, 'enc-home');
  const sampleState: SessionState = {
    cookies: [
      {
        name: 'MSISAuth',
        value: 'ultra-sensitive-adfs-token',
        domain: 'sts.cuhk.edu.cn',
        path: '/adfs',
        expires: 1_900_000_000,
        httpOnly: true,
        secure: true,
        sameSite: 'None',
      },
      {
        name: 'JSESSIONID',
        value: 'bb-root-session',
        domain: 'bb.cuhk.edu.cn',
        path: '/',
        expires: -1,
        httpOnly: false,
        secure: true,
        sameSite: 'Lax',
      },
    ],
    origins: [
      {
        origin: 'https://sts.cuhk.edu.cn',
        localStorage: [{ name: 'duo_device', value: 'trusted' }],
      },
    ],
  };

  // Step 1: Without STORAGE_ENCRYPTION_SECRET, storage-state.json stays plaintext JSON
  await withEnv({ BB_SYNC_HOME: encHome, STORAGE_ENCRYPTION_SECRET: undefined }, async () => {
    const file = session.getStateFile();
    assert.equal(path.dirname(file), path.resolve(encHome));
    await store.writeSessionState(sampleState, file);
    const rawOnDisk = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(rawOnDisk.encrypted, undefined);
    assert.equal(rawOnDisk.cookies[0].value, 'ultra-sensitive-adfs-token');
  });

  // Step 2: Enable STORAGE_ENCRYPTION_SECRET -> seamlessly reads legacy plaintext and upgrades on next saveSession()
  await withEnv(
    { BB_SYNC_HOME: encHome, STORAGE_ENCRYPTION_SECRET: 'test-32byte-derivation-secret-key' },
    async () => {
      const file = session.getStateFile();
      const metaBefore = await store.readSessionStateWithMeta<SessionState>(
        { cookies: [], origins: [] },
        file,
      );
      assert.equal(metaBefore.exists, true);
      assert.equal(metaBefore.encrypted, false);
      assert.deepEqual(metaBefore.state, sampleState);

      // Even when cookies have not changed, saveSession() upgrades plaintext to AES-256-GCM envelope on disk
      await session.saveSession(sampleState, sampleState, 'https://bb.cuhk.edu.cn');

      const rawText = await fs.readFile(file, 'utf8');
      assert.ok(!rawText.includes('ultra-sensitive-adfs-token'));
      assert.ok(!rawText.includes('bb-root-session'));

      const envelope = JSON.parse(rawText);
      assert.equal(envelope.encrypted, true);
      assert.equal(envelope.v, 1);
      assert.equal(Buffer.from(envelope.iv, 'base64').length, 12);
      assert.equal(Buffer.from(envelope.tag, 'base64').length, 16);
      assert.ok(typeof envelope.data === 'string' && envelope.data.length > 0);

      const roundTrip = await store.readSessionState<SessionState>(
        { cookies: [], origins: [] },
        file,
      );
      assert.deepEqual(roundTrip, sampleState);
    },
  );

  // Step 3: Wrong secret or missing secret rejects tampered/unauthenticated decryption
  await withEnv(
    { BB_SYNC_HOME: encHome, STORAGE_ENCRYPTION_SECRET: 'wrong-secret' },
    async () => {
      await assert.rejects(
        store.readSessionState({ cookies: [], origins: [] }, session.getStateFile()),
        /无法解密/,
      );
    },
  );
  await withEnv({ BB_SYNC_HOME: encHome, STORAGE_ENCRYPTION_SECRET: undefined }, async () => {
    await assert.rejects(
      store.readSessionState({ cookies: [], origins: [] }, session.getStateFile()),
      /STORAGE_ENCRYPTION_SECRET/,
    );
  });
});

test('bootId prevents container PID 1 same-PID restart deadlocks, cleans stale locks/temps, and marks interrupted jobs failed', async () => {
  const pidHome = path.join(rootTemp, 'pid1-home');
  const oldContainerBootId = '00000000-0000-4000-8000-000000000001';
  assert.notEqual(store.bootId, oldContainerBootId);

  await withEnv({ BB_SYNC_HOME: pidHome, BB_RUNTIME_MODE: 'server' }, async () => {
    const jobsDir = path.join(pidHome, 'jobs');
    await fs.mkdir(jobsDir, { recursive: true });

    // Simulate previous container crash where PID was identical to our current alive process.pid (like PID 1)
    const staleDownloadLock = path.join(pidHome, 'download.lock');
    await fs.writeFile(
      staleDownloadLock,
      JSON.stringify({
        pid: process.pid,
        bootId: oldContainerBootId,
        acquiredAt: new Date(Date.now() - 5_000).toISOString(),
        token: crypto.randomUUID(),
      }),
    );

    const staleLoginLock = path.join(pidHome, 'login.lock');
    await fs.writeFile(
      staleLoginLock,
      JSON.stringify({
        pid: process.pid,
        bootId: oldContainerBootId,
        acquiredAt: new Date(Date.now() - 5_000).toISOString(),
      }),
    );

    const staleTemp = path.join(pidHome, `config.json.${oldContainerBootId}.orphan.tmp`);
    await fs.writeFile(staleTemp, 'partial');

    const interruptedJobId = '11111111-1111-4111-8111-111111111111';
    await store.writeJson(path.join(jobsDir, `${interruptedJobId}.json`), {
      id: interruptedJobId,
      status: 'running',
      startedAt: new Date(Date.now() - 10_000).toISOString(),
      courseIds: ['_1_1'],
      results: [],
      warnings: [],
      pid: process.pid,
      bootId: oldContainerBootId,
    });

    // 1. Direct lock() acquisition must immediately succeed despite same alive process.pid!
    const releaseDownload = await store.lock('download');
    const activeLockJson = JSON.parse(await fs.readFile(staleDownloadLock, 'utf8'));
    assert.equal(activeLockJson.pid, process.pid);
    assert.equal(activeLockJson.bootId, store.bootId);

    // Contending for a lock held by the CURRENT bootId must still properly block
    await assert.rejects(store.lock('download'), /另一个操作正在进行/);

    // 2. cleanupStaleRuntime() cleans old bootId's login.lock, orphan .tmp, and interrupted running job,
    //    while leaving the active current-bootId download.lock untouched!
    const summary = await store.cleanupStaleRuntime();
    assert.equal(summary.removedLocks, 1);
    assert.equal(summary.removedTempFiles, 1);
    assert.equal(summary.recoveredJobs, 1);

    assert.equal(
      await fs.stat(staleLoginLock).catch(() => null),
      null,
      'stale login.lock from previous bootId should be removed',
    );
    assert.equal(await fs.stat(staleTemp).catch(() => null), null);
    assert.ok(
      await fs.stat(staleDownloadLock).catch(() => null),
      'active lock of current bootId must remain intact',
    );

    const recovered = await jobs.getJob(interruptedJobId);
    assert.equal(recovered.status, 'failed');
    assert.ok(recovered.finishedAt);
    assert.ok(recovered.error);

    await releaseDownload();
    assert.equal(await fs.stat(staleDownloadLock).catch(() => null), null);
  });
});

test('streaming download via Blackboard + CookieJarHttpClient persists rotated Set-Cookie values back to storage-state.json', async () => {
  const streamHome = path.join(rootTemp, 'stream-home');
  const downloadDir = path.join(rootTemp, 'stream-downloads');
  const pdfPayload = Buffer.from('%PDF-1.7-streaming-cookie-rotation-content');

  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');
    const cookies = req.headers.cookie || '';

    if (u.pathname === '/bbcswebdav/xid-rotate') {
      assert.ok(cookies.includes('JSESSIONID=initial-bb'));
      res.writeHead(302, {
        location: '/bbcswebdav/courses/CIE6053/LectureNotes.pdf',
        'set-cookie': 'JSESSIONID=rotated-on-302; Path=/; HttpOnly; SameSite=Lax',
      });
      res.end();
      return;
    }
    if (u.pathname === '/bbcswebdav/courses/CIE6053/LectureNotes.pdf') {
      // Hop 2 must already carry the cookie rotated on the 302 redirect!
      assert.ok(cookies.includes('JSESSIONID=rotated-on-302'));
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="LectureNotes.pdf"',
        'content-length': String(pdfPayload.length),
        etag: '"stream-v1"',
        'set-cookie': 's_session_id=rotated-on-200-stream; Path=/; HttpOnly; SameSite=Lax',
      });
      res.end(pdfPayload);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    await withEnv(
      {
        BB_SYNC_HOME: streamHome,
        STORAGE_ENCRYPTION_SECRET: 'stream-encryption-secret',
      },
      async () => {
        await store.writeJson(path.join(streamHome, 'config.json'), {
          baseUrl,
          downloadRoot: downloadDir,
          courseDirectories: {},
          browserChannel: 'msedge',
        });
        await store.writeSessionState(
          {
            cookies: [
              {
                name: 'JSESSIONID',
                value: 'initial-bb',
                domain: '127.0.0.1',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: false,
                sameSite: 'Lax',
              },
            ],
            origins: [],
          },
          session.getStateFile(),
        );

        const course: Course = {
          id: '_1_1',
          code: 'CIE6053',
          name: 'CIE6053 Test',
          term: 'AY2026-27 Term 1',
          url: `${baseUrl}/course`,
        };
        const resource: Resource = {
          id: '_1_1:_99_1',
          courseId: course.id,
          name: 'Lecture Notes',
          kind: 'file',
          url: `${baseUrl}/bbcswebdav/xid-rotate`,
          downloadUrl: `${baseUrl}/bbcswebdav/xid-rotate`,
          path: ['Lecture Notes'],
        };
        const catalog: Catalog = {
          course,
          resources: [resource],
          scannedAt: new Date().toISOString(),
          warnings: [],
        };

        const client = await Blackboard.open();
        try {
          const item = await downloads.downloadOne(client, resource, catalog);
          assert.equal(item.status, 'downloaded');
          assert.ok(item.file);
          assert.deepEqual(await fs.readFile(item.file), pdfPayload);

          // Rotated cookies must ALREADY be flushed to encrypted storage-state.json even before client.close()
          const midSaved = await store.readSessionState<SessionState>(
            { cookies: [], origins: [] },
            session.getStateFile(),
          );
          assert.equal(
            midSaved.cookies.find(c => c.name === 'JSESSIONID')?.value,
            'rotated-on-302',
          );
          assert.equal(
            midSaved.cookies.find(c => c.name === 's_session_id')?.value,
            'rotated-on-200-stream',
          );
        } finally {
          await client.close();
        }
      },
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
  }
});

test('BB_ALLOWED_DOWNLOAD_ROOTS enforces sandbox allowlist and rejects symlink escape, server authStatus/beginLogin, AJAX courses fallback, and in-process job cancellation', async () => {
  const serverHome = path.join(rootTemp, 'server-feature-home');
  const allowedDir = path.join(rootTemp, 'allowed-root');
  const outsideDir = path.join(rootTemp, 'outside-root');
  await fs.mkdir(allowedDir, { recursive: true });
  await fs.mkdir(outsideDir, { recursive: true });
  const symlinkEscape = path.join(allowedDir, 'escape-link');
  await fs.symlink(
    outsideDir,
    symlinkEscape,
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  // 1. Sandbox validation (including missing config.json read-only listResources vs write rejection)
  const noConfigHome = path.join(rootTemp, 'no-config-sandbox-home');
  await withEnv(
    {
      BB_SYNC_HOME: noConfigHome,
      BB_ALLOWED_DOWNLOAD_ROOTS: allowedDir,
    },
    async () => {
      // With no config.json present, config().downloadRoot defaults to allowedRoots[0]
      const defaultCfg = await store.config();
      assert.equal(defaultCfg.downloadRoot, path.resolve(allowedDir));

      const roCourse: Course = {
        id: '_55_1',
        code: 'CIE6016',
        name: 'Read Only Course',
        url: 'https://bb.cuhk.edu.cn/course',
      };
      const roResource: Resource = {
        id: '_55_1:_10_1',
        courseId: roCourse.id,
        name: 'Note',
        kind: 'page',
        url: roCourse.url,
        path: ['Note'],
        body: 'Read-only check without config.json',
      };
      const roCatalog: Catalog = {
        course: roCourse,
        resources: [roResource],
        scannedAt: new Date().toISOString(),
        warnings: [],
      };
      await store.writeJson(path.join(noConfigHome, 'courses.json'), [roCourse]);
      await store.writeJson(catalogFile(roCourse.id), roCatalog);

      // Read-only listResources(refresh=false) and courseDirectory() must NOT throw without config.json
      const resolvedDir = await downloads.courseDirectory(roCourse);
      assert.ok(resolvedDir.startsWith(path.resolve(allowedDir)));
      const listed = await listResources('CIE6016', false);
      assert.equal(listed.total, 1);
      assert.equal(listed.resources[0].downloaded, false);

      // Even if config.json maps a course outside BB_ALLOWED_DOWNLOAD_ROOTS, read-only listResources still works,
      // while ensureDirectory / downloadOne strictly block any filesystem write outside the allowlist!
      await store.writeJson(path.join(noConfigHome, 'config.json'), {
        baseUrl: 'https://bb.cuhk.edu.cn',
        downloadRoot: outsideDir,
        courseDirectories: { [roCourse.id]: path.join(outsideDir, 'CIE6016') },
        browserChannel: 'msedge',
      });
      const listedOutside = await listResources('CIE6016', false);
      assert.equal(listedOutside.total, 1);

      await assert.rejects(
        downloads.ensureDirectory(outsideDir, path.join(outsideDir, 'CIE6016')),
        /BB_ALLOWED_DOWNLOAD_ROOTS/,
      );
      await assert.rejects(
        downloads.downloadOne(
          { baseUrl: 'https://bb.cuhk.edu.cn' } as any,
          roResource,
          roCatalog,
        ),
        /BB_ALLOWED_DOWNLOAD_ROOTS/,
      );
    },
  );

  await withEnv(
    {
      BB_SYNC_HOME: serverHome,
      BB_ALLOWED_DOWNLOAD_ROOTS: allowedDir,
    },
    async () => {
      assert.equal(
        await store.assertAllowedDownloadPath(path.join(allowedDir, 'Term1', 'CIE6053')),
        path.resolve(allowedDir, 'Term1', 'CIE6053'),
      );
      await assert.rejects(
        store.assertAllowedDownloadPath(path.join(outsideDir, 'CIE6053')),
        /BB_ALLOWED_DOWNLOAD_ROOTS/,
      );
      await assert.rejects(
        store.assertAllowedDownloadPath(path.join(symlinkEscape, 'nested-course')),
        /BB_ALLOWED_DOWNLOAD_ROOTS/,
      );
    },
  );

  // 2. Server mode beginLogin() & authStatus() three-state healthState + pure HTTP refreshAjaxModule CDATA fallback + in-process AbortSignal job
  let portalMode: 'ok' | 'down' | 'expired' = 'ok';
  let slowStreamHold = true;

  const server = http.createServer((req, res) => {
    const u = new URL(req.url!, 'http://127.0.0.1');
    if (portalMode === 'down') {
      res.writeHead(503);
      res.end('Upstream maintenance');
      return;
    }
    if (portalMode === 'expired') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<input type="password">');
      return;
    }
    if (
      u.pathname === '/webapps/portal/execute/tabs/tabAction' &&
      u.searchParams.get('action') === 'refreshAjaxModule'
    ) {
      res.writeHead(200, { 'content-type': 'application/xml;charset=UTF-8' });
      res.end(
        '<?xml version="1.0"?><contents><![CDATA[<ul class="courseListing"><li><a href="/webapps/blackboard/execute/launcher?type=Course&id=_77_1&url=">CIE605326104808: CIE6053: Server Course</a></li></ul>]]></contents>',
      );
      return;
    }
    if (u.pathname === '/webapps/portal/execute/tabs/tabAction') {
      // Initial portal HTML intentionally contains no courses so courses() exercises refreshAjaxModule fallback
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end('<a href="/webapps/login/?action=logout">Logout</a><div id="module:_22_1">Loading...</div>');
      return;
    }
    if (u.pathname === '/webapps/blackboard/execute/launcher') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<div id="courseMenuPalette_contents"><a href="/webapps/blackboard/content/listContent.jsp?course_id=_77_1&content_id=_80_1">Content</a></div>',
      );
      return;
    }
    if (u.pathname === '/webapps/blackboard/content/listContent.jsp') {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(
        '<ul id="content_listContainer"><li id="contentListItem:_81_1"><h3><a href="/bbcswebdav/slow.pdf">Slow.pdf</a></h3></li></ul>',
      );
      return;
    }
    if (u.pathname === '/bbcswebdav/slow.pdf') {
      res.writeHead(200, {
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="Slow.pdf"',
        'content-length': slowStreamHold ? '1048576' : '11',
      });
      res.write(Buffer.from('%PDF-start-'));
      if (!slowStreamHold) {
        res.end();
      }
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    await withEnv(
      {
        BB_SYNC_HOME: serverHome,
        BB_RUNTIME_MODE: 'server',
        BB_ALLOWED_DOWNLOAD_ROOTS: allowedDir,
      },
      async () => {
        await store.writeJson(path.join(serverHome, 'config.json'), {
          baseUrl,
          downloadRoot: path.join(allowedDir, 'courses'),
          courseDirectories: {},
          browserChannel: 'msedge',
        });

        // No saved state yet -> reauth_required, and beginLogin returns explicit server-mode guidance without launching Edge
        const initialStatus = await auth.authStatus();
        assert.equal(initialStatus.connection, 'not_connected');
        assert.equal(initialStatus.healthState, 'reauth_required');

        const serverLogin = await auth.beginLogin();
        assert.equal(serverLogin.status, 'failed');
        assert.equal((serverLogin as any).runtimeMode, 'server');
        assert.match((serverLogin as any).error, /BB_RUNTIME_MODE=server/);

        // Save valid session -> healthy + pure HTTP refreshAjaxModule XML CDATA course discovery
        await store.writeSessionState(
          {
            cookies: [
              {
                name: 'JSESSIONID',
                value: 'valid-server-session',
                domain: '127.0.0.1',
                path: '/',
                expires: -1,
                httpOnly: true,
                secure: false,
                sameSite: 'Lax',
              },
            ],
            origins: [],
          },
          session.getStateFile(),
        );

        const healthy = await auth.authStatus();
        assert.equal(healthy.authenticated, true);
        assert.equal(healthy.healthState, 'healthy');

        const bb = await Blackboard.open();
        try {
          const discovered = await bb.courses();
          assert.equal(discovered.length, 1);
          assert.equal(discovered[0].id, '_77_1');
          assert.equal(discovered[0].code, 'CIE6053');
        } finally {
          await bb.close();
        }

        // Upstream 503 -> degraded_upstream
        portalMode = 'down';
        const degraded = await auth.authStatus({ recover: false });
        assert.equal(degraded.connection, 'unavailable');
        assert.equal(degraded.healthState, 'degraded_upstream');

        // Expired -> reauth_required
        portalMode = 'expired';
        const expired = await auth.authStatus({ recover: false });
        assert.equal(expired.connection, 'expired');
        assert.equal(expired.healthState, 'reauth_required');

        // In-process job execution with AbortSignal / cancelJob graceful termination
        portalMode = 'ok';
        slowStreamHold = true;
        const started = await jobs.startJob(['_77_1'], undefined, true);
        // Wait briefly for download stream to begin
        await new Promise(r => setTimeout(r, 150));
        const cancelled = await jobs.cancelJob(started.id, '收到 SIGTERM 信号，优雅中止任务');
        assert.equal(cancelled.status, 'failed');
        assert.match(cancelled.error || '', /SIGTERM/);

        // Ensure no .part temp file remains in destination directory
        const courseDir = path.join(allowedDir, 'courses', 'Unspecified-Term', 'CIE6053_77_1', 'Content');
        const leftover = await fs.readdir(courseDir).catch(() => [] as string[]);
        assert.equal(leftover.filter(name => name.endsWith('.part')).length, 0);

        // Next in-process job after cancellation still runs to completion cleanly
        slowStreamHold = false;
        const completedQueued = await jobs.startJob(['_77_1'], undefined, true);
        const finished = await jobs.waitForJob(completedQueued.id, 10_000);
        assert.equal(finished.status, 'completed');
        assert.equal(finished.results.length, 1);
        assert.equal(finished.results[0].status, 'downloaded');
      },
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>(r => server.close(() => r()));
  }
});
