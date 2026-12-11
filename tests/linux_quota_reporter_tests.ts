import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

async function run() {
  const tmpHome = mkdtempSync(join(tmpdir(), 'fqd-reporter-test-'));
  const stateDir = join(tmpHome, 'pool-state');
  const cacheDir = join(tmpHome, '.cache');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const prevHome = process.env.HOME;
  const prevStateDir = process.env.FM_AGY_STATE_DIR;
  process.env.HOME = tmpHome;
  process.env.FM_AGY_STATE_DIR = stateDir;

  const mod: any = await import('../scripts/linux-quota-reporter.mjs' as string);
  const {
    parseAgyUsageOutput,
    parseAgyModelsOutput,
    classifyAgyCliError,
    extractAntigravityCli,
    getAgyVersion,
    inspectLocalIdentity,
    readFreshPoolState,
    withAgyLiveLock,
    main,
  } = mod;

  try {
    // 1. TSV parser: Gemini + 3p groups, remaining % -> usedPct conversion, CRLF
    const tsvFull = [
      'Gemini Models\tWeekly\t9%\t2026-12-13T05:42:15Z',
      'Gemini Models\tFive Hour\t93%\t2026-12-11T10:37:54Z',
      'Claude and GPT models\tWeekly\t100%\t',
      'Claude and GPT models\t5h\t85\t2026-12-11T11:00:00Z',
    ].join('\r\n');
    const bFull = parseAgyUsageOutput(tsvFull);
    assert.equal(bFull.length, 4);
    assert.deepEqual(
      bFull.map((b: any) => ({ id: b.id, family: b.family, windowType: b.windowType, remainingPct: b.remainingPct, usedPct: b.usedPct })),
      [
        { id: 'gemini_weekly', family: 'gemini', windowType: 'weekly_7d', remainingPct: 9, usedPct: 91 },
        { id: 'gemini_5h', family: 'gemini', windowType: 'session_5h', remainingPct: 93, usedPct: 7 },
        { id: '3p_weekly', family: '3p', windowType: 'weekly_7d', remainingPct: 100, usedPct: 0 },
        { id: '3p_5h', family: '3p', windowType: 'session_5h', remainingPct: 85, usedPct: 15 },
      ]
    );
    assert.equal(bFull[0].resetsAt, '2026-12-13T05:42:15.000Z');
    assert.equal(bFull[2].resetsAt, null);

    // 2. Gemini group absent
    const tsvNoGemini = 'Claude and GPT models\tWeekly\t75%\t2026-12-13T00:00:00Z\n';
    const bNoGemini = parseAgyUsageOutput(tsvNoGemini);
    assert.equal(bNoGemini.length, 1);
    assert.equal(bNoGemini[0].id, '3p_weekly');

    // 3. Unknown pct ("quota info unavailable" and error text with digits) -> null, NEVER 0/100/429/5
    const tsvUnknown = [
      'Gemini Models\tWeekly\tquota info unavailable\t',
      'Gemini Models\tFive Hour\tHTTP 429: quota info unavailable\t',
      'Claude and GPT models\t5h\t5h quota unavailable\t',
    ].join('\n');
    const bUnknown = parseAgyUsageOutput(tsvUnknown);
    assert.equal(bUnknown.length, 3);
    for (const b of bUnknown) {
      assert.equal(b.remainingPct, null);
      assert.equal(b.usedPct, null);
      assert.ok(typeof b.reason === 'string' && b.reason.length > 0);
    }

    // 4. Unknown group -> family 'other', id 'other_<slug>_<window>'
    const tsvOther = 'Veo Models\tWeekly\t40%\t2026-12-15T00:00:00Z\n';
    const bOther = parseAgyUsageOutput(tsvOther);
    assert.equal(bOther.length, 1);
    assert.equal(bOther[0].family, 'other');
    assert.equal(bOther[0].id, 'other_veo_models_weekly');
    assert.equal(bOther[0].remainingPct, 40);
    assert.equal(bOther[0].usedPct, 60);

    // 5. parseAgyModelsOutput
    const modelsOut = 'Fetching models...\r\ngemini-4-neon-high\tGemini 4 Neon\r\nclaude-opus-5-5-high\r\ngemini-4-neon-high\r\nerror\r\n';
    assert.deepEqual(parseAgyModelsOutput(modelsOut), ['gemini-4-neon-high', 'claude-opus-5-5-high']);

    // 6. getAgyVersion invalidates cache on binary mtime/size change
    const fakeBin = join(tmpHome, 'fake-agy');
    writeFileSync(fakeBin, '#!/bin/sh\necho "1.5.14"\n');
    chmodSync(fakeBin, 0o755);
    assert.equal(getAgyVersion({ agyBin: fakeBin, cacheDir, homeDir: tmpHome }), '1.5.14');
    writeFileSync(fakeBin, '#!/bin/sh\necho "1.5.28"\n');
    const future = new Date(Date.now() + 5000);
    utimesSync(fakeBin, future, future);
    assert.equal(getAgyVersion({ agyBin: fakeBin, cacheDir, homeDir: tmpHome }), '1.5.28');

    // 7. inspectLocalIdentity('antigravity'): refresh_token without access_token is NOT loggedOut
    const agyDir = join(tmpHome, '.gemini', 'antigravity-cli');
    mkdirSync(agyDir, { recursive: true });
    const credFile = join(agyDir, 'antigravity-oauth-token');
    writeFileSync(
      credFile,
      JSON.stringify({
        id_token_email: 'pool@example.com',
        token: { refresh_token: 'rt-secret', expiry: '2020-01-01T00:00:00Z' },
      })
    );
    const idInfo = inspectLocalIdentity('antigravity', { homeDir: tmpHome });
    assert.equal(idInfo.loggedOut, false);
    assert.equal(idInfo.email, 'pool@example.com');
    assert.ok(idInfo.idKey);

    // 8. Recursion guard: FQD_REPORTER_NO_RECURSE=1 exits immediately
    const prevRecurse = process.env.FQD_REPORTER_NO_RECURSE;
    process.env.FQD_REPORTER_NO_RECURSE = '1';
    await main();
    if (prevRecurse === undefined) delete process.env.FQD_REPORTER_NO_RECURSE;
    else process.env.FQD_REPORTER_NO_RECURSE = prevRecurse;

    // 9. withAgyLiveLock: real flock + cross-user pacing + last-live-query
    let sleptMs = 0;
    writeFileSync(join(stateDir, 'last-live-query'), `${Math.floor(Date.now() / 1000) - 10}\totheruser\n`);
    await withAgyLiveLock(
      'piyushk',
      async () => 'ok',
      {
        stateDir,
        pacingSec: 60,
        waitSec: 5,
        sleepFn: async (ms: number) => {
          sleptMs = ms;
        },
      }
    );
    assert.ok(sleptMs >= 45_000 && sleptMs <= 60_000, `Expected ~50s pacing sleep, got ${sleptMs}`);
    const lastLine = readFileSync(join(stateDir, 'last-live-query'), 'utf8').trim();
    assert.ok(lastLine.endsWith('\tpiyushk'));

    // 9b. Shared (world-writable) state dir: a planted symlink at the lock path
    // must not be followed, so another local user cannot redirect our writes.
    const symDir = join(tmpHome, 'pool-state-symlink');
    mkdirSync(symDir, { recursive: true });
    const victim = join(tmpHome, 'victim.txt');
    writeFileSync(victim, 'untouched');
    symlinkSync(victim, join(symDir, 'live-query.lock'));
    await assert.rejects(
      withAgyLiveLock('piyushk', async () => 'ok', { stateDir: symDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true && err?.code === 'ELOOP'
    );
    assert.equal(readFileSync(victim, 'utf8'), 'untouched');

    // 9c. A non-regular file planted at the lock path (FIFO, directory) is refused without hanging.
    const fifoDir = join(tmpHome, 'pool-state-fifo');
    mkdirSync(fifoDir, { recursive: true });
    execFileSync('mkfifo', [join(fifoDir, 'live-query.lock')]);
    let fifoRan = false;
    await assert.rejects(
      withAgyLiveLock('piyushk', async () => (fifoRan = true), { stateDir: fifoDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true
    );
    assert.equal(fifoRan, false);
    const dirLockDir = join(tmpHome, 'pool-state-dirlock');
    mkdirSync(join(dirLockDir, 'live-query.lock'), { recursive: true });
    await assert.rejects(
      withAgyLiveLock('piyushk', async () => 'ok', { stateDir: dirLockDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true
    );

    // 9d. A symlinked state dir, or a shared writable dir without the sticky bit, is refused.
    const realDir = join(tmpHome, 'pool-state-real');
    mkdirSync(realDir, { recursive: true });
    const linkDir = join(tmpHome, 'pool-state-link');
    symlinkSync(realDir, linkDir);
    await assert.rejects(
      withAgyLiveLock('piyushk', async () => 'ok', { stateDir: linkDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true && err?.code === 'ENOTDIR'
    );
    const openDir = join(tmpHome, 'pool-state-nosticky');
    mkdirSync(openDir, { recursive: true });
    chmodSync(openDir, 0o777);
    await assert.rejects(
      withAgyLiveLock('piyushk', async () => 'ok', { stateDir: openDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true && err?.code === 'EPERM'
    );

    // 9e. A fresh sticky shared dir (like /tmp/fm-agy-pool, mode 1777) acquires normally, creates a
    // shareable 0666 regular lock file, and still paces after another user's query.
    const stickyDir = join(tmpHome, 'pool-state-sticky');
    mkdirSync(stickyDir, { recursive: true });
    chmodSync(stickyDir, 0o1777);
    writeFileSync(join(stickyDir, 'last-live-query'), `${Math.floor(Date.now() / 1000) - 45}\totheruser\n`);
    const stickySleeps: number[] = [];
    const stickyRes = await withAgyLiveLock('piyushk', async () => 'acquired', {
      stateDir: stickyDir,
      pacingSec: 60,
      waitSec: 2,
      sleepFn: async (ms: number) => {
        stickySleeps.push(ms);
      },
    });
    assert.equal(stickyRes, 'acquired');
    assert.equal(stickySleeps.length, 1);
    assert.ok(stickySleeps[0] >= 14_000 && stickySleeps[0] <= 16_000, `expected ~15s pacing sleep, got ${stickySleeps[0]}`);
    const lockStat = lstatSync(join(stickyDir, 'live-query.lock'));
    assert.ok(lockStat.isFile());
    assert.equal(lockStat.mode & 0o777, 0o666);
    assert.ok(readFileSync(join(stickyDir, 'last-live-query'), 'utf8').endsWith('\tpiyushk\n'));

    // 10. No googleapis.com fetch + pool state.json / models.json dedupe + agy CLI fixture execution
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      const host = new URL(String(url)).hostname;
      if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) {
        throw new Error(`Forbidden googleapis.com call: ${url}`);
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as any;

    try {
      const nowSec = Math.floor(Date.now() / 1000);
      writeFileSync(
        join(stateDir, 'piyushk.state.json'),
        JSON.stringify({
          user: 'piyushk',
          quota: {
            'Gemini Models': {
              weekly_pct: 7,
              weekly_reset: '2026-12-13T05:42:15Z',
              five_hour_pct: 86,
              five_hour_reset: '2026-12-11T07:55:33Z',
              checked_at: nowSec - 30,
            },
          },
        })
      );
      writeFileSync(
        join(stateDir, 'piyushk.models.json'),
        JSON.stringify({ user: 'piyushk', fetched_at: nowSec - 60, models: ['gemini-4-neon-high', 'gemini-4-hydrogen-high'] })
      );

      let agyCalls = 0;
      const resFromPool = await extractAntigravityCli(idInfo, {}, 'piyushk', 900, {
        stateDir,
        cacheDir,
        execAgy: async () => {
          agyCalls++;
          return { stdout: '', stderr: '' };
        },
      });
      assert.equal(agyCalls, 0, 'Fresh pool state.json + models.json must skip calling agy');
      assert.equal(resFromPool.status, 'ok');
      assert.equal(resFromPool.buckets.length, 2);
      assert.equal(resFromPool.buckets[0].remainingPct, 7);
      assert.equal(resFromPool.buckets[0].usedPct, 93);
      assert.deepEqual(resFromPool.availableModels, ['gemini-4-neon-high', 'gemini-4-hydrogen-high']);

      // When pool state is stale, extractAntigravityCli runs agy -p /usage (under lock) even if token expiry is in the past
      rmSync(join(stateDir, 'piyushk.state.json'));
      const calls: string[][] = [];
      const resFromCli = await extractAntigravityCli(idInfo, {}, 'piyushk', 900, {
        stateDir,
        cacheDir,
        withLock: async (_u: string, fn: () => Promise<any>) => fn(),
        execAgy: async (args: string[]) => {
          calls.push(args);
          return { stdout: tsvFull, stderr: '' };
        },
      });
      assert.deepEqual(calls, [['-p', '/usage']]);
      assert.equal(resFromCli.status, 'ok');
      assert.equal(resFromCli.buckets.length, 4);

      // Error handling: non-zero exit / rate limit maps to rate_limited with empty buckets and no retry
      let errCalls = 0;
      const errRes = await extractAntigravityCli(idInfo, {}, 'piyushk', 900, {
        stateDir,
        cacheDir,
        withLock: async (_u: string, fn: () => Promise<any>) => fn(),
        execAgy: async () => {
          errCalls++;
          throw new Error('HTTP 429 Too Many Requests');
        },
      });
      assert.equal(errCalls, 1, 'Must not retry inside the same run');
      assert.equal(errRes.status, 'rate_limited');
      assert.deepEqual(errRes.buckets, []);

      // Pool-dedupe path carries forward the last agy-reported non-Gemini (3p) windows instead of dropping them,
      // reports the pool's checked_at as activeAt, and makes no agy call.
      const poolCheckedAt = Math.floor(Date.now() / 1000) - 45;
      const writePoolState = () =>
        writeFileSync(
          join(stateDir, 'piyushk.state.json'),
          JSON.stringify({
            user: 'piyushk',
            quota: { 'Gemini Models': { weekly_pct: 7, weekly_reset: '2026-12-13T05:42:15Z', five_hour_pct: 86, five_hour_reset: '2026-12-11T07:55:33Z', checked_at: poolCheckedAt } },
          })
        );
      writePoolState();
      let carryAgyCalls = 0;
      const carryOpts = {
        stateDir,
        cacheDir,
        execAgy: async () => {
          carryAgyCalls++;
          return { stdout: '', stderr: '' };
        },
      };
      const carryRes = await extractAntigravityCli(idInfo, {}, 'piyushk', 900, carryOpts);
      assert.equal(carryAgyCalls, 0);
      assert.equal(carryRes.activeAt, new Date(poolCheckedAt * 1000).toISOString());
      assert.deepEqual(
        carryRes.buckets.map((b: any) => [b.id, b.remainingPct]),
        [
          ['gemini_weekly', 7],
          ['gemini_5h', 86],
          ['3p_weekly', 100],
          ['3p_5h', 85],
        ]
      );

      // A carried 5h reading with no reset time is reported as unknown even when recent: it is pushed under the
      // pool's newer checked_at, so the server could not age it out from its own reading time
      const rawCacheFile = join(cacheDir, 'fqd-last-quota-raw-antigravity.json');
      const cachedRaw = JSON.parse(readFileSync(rawCacheFile, 'utf8'));
      writeFileSync(
        rawCacheFile,
        JSON.stringify({
          ...cachedRaw,
          fetchedAt: new Date(Date.now() - 6 * 3600_000).toISOString(),
          rawUsage: 'Claude and GPT models\tWeekly\t60%\t2026-12-13T00:00:00Z\nClaude and GPT models\t5h\t40%\t\n',
        })
      );
      const staleCarry = await extractAntigravityCli(idInfo, {}, 'piyushk', 900, carryOpts);
      writeFileSync(
        rawCacheFile,
        JSON.stringify({
          ...cachedRaw,
          fetchedAt: new Date(Date.now() - 4 * 3600_000).toISOString(),
          rawUsage: 'Claude and GPT models\t5h\t40%\t\n',
        })
      );
      const recentCarry = await extractAntigravityCli(idInfo, {}, 'piyushk', 900, carryOpts);
      assert.equal(recentCarry.buckets.find((b: any) => b.id === '3p_5h').remainingPct, null);
      const stale3p5h = staleCarry.buckets.find((b: any) => b.id === '3p_5h');
      assert.equal(stale3p5h.remainingPct, null);
      assert.equal(stale3p5h.usedPct, null);
      assert.equal(staleCarry.buckets.find((b: any) => b.id === '3p_weekly').remainingPct, 60);

      // A cache written for a different account is never carried forward
      writeFileSync(rawCacheFile, JSON.stringify({ ...cachedRaw, email: 'someone-else@example.com' }));
      const otherAcct = await extractAntigravityCli(idInfo, {}, 'piyushk', 900, carryOpts);
      assert.deepEqual(otherAcct.buckets.map((b: any) => b.id), ['gemini_weekly', 'gemini_5h']);
      rmSync(join(stateDir, 'piyushk.state.json'));
    } finally {
      globalThis.fetch = origFetch;
    }

    // 11. classifyAgyCliError
    assert.equal(classifyAgyCliError('429 rate limit exceeded').status, 'rate_limited');
    assert.equal(classifyAgyCliError('403 Terms of Service').status, 'quarantined');
    assert.equal(classifyAgyCliError('401 invalid_grant').status, 'reauth_required');
    assert.equal(classifyAgyCliError('ETIMEDOUT').status, 'error');

    // 11b. Status codes only match as whole tokens (e.g. a language-server port must not look like an HTTP status)
    assert.equal(classifyAgyCliError('language server listening on 127.0.0.1:42913').status, 'error');
    assert.equal(classifyAgyCliError('connect ECONNREFUSED 127.0.0.1:40312').status, 'error');
    assert.equal(classifyAgyCliError('rpc error: code = PermissionDenied desc = PERMISSION_DENIED').status, 'quarantined');
    assert.equal(classifyAgyCliError('dial tcp 127.0.0.1:429: connection refused').status, 'error');
    assert.equal(classifyAgyCliError('telemetry disabled').status, 'error');
    assert.equal(classifyAgyCliError('Your account has been disabled').status, 'quarantined');

    // 11c. Local lock failures (EACCES on live-query.lock, flock timeout) are not account errors:
    // nothing is pushed (null) and no upstream backoff/reauth halt is recorded.
    const lockStateDir = join(tmpHome, 'lock-state');
    mkdirSync(lockStateDir, { recursive: true });
    const lockFile = join(lockStateDir, 'live-query.lock');
    writeFileSync(lockFile, '');
    chmodSync(lockFile, 0o000);
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) {
      const eaccesState: any = {};
      let eaccesAgyCalls = 0;
      const eaccesRes = await extractAntigravityCli(idInfo, eaccesState, 'piyushk', 900, {
        stateDir: lockStateDir,
        cacheDir,
        waitSec: 1,
        pacingSec: 0,
        execAgy: async () => {
          eaccesAgyCalls++;
          return { stdout: tsvFull, stderr: '' };
        },
      });
      assert.equal(eaccesRes, null, 'EACCES on the shared lock must not be reported as an account status');
      assert.equal(eaccesAgyCalls, 0);
      assert.ok(!eaccesState.haltedCredMtimeMs, 'EACCES must not set a reauth halt');
      assert.ok(!eaccesState.backoffUntil, 'EACCES must not record an upstream backoff');
    }
    chmodSync(lockFile, 0o666);

    const lockHolder = execFileSync('sh', ['-c', `flock -x "${lockFile}" sleep 4 >/dev/null 2>&1 & echo $!`], { encoding: 'utf8' }).trim();
    try {
      await new Promise((r) => setTimeout(r, 300));
      const timeoutState: any = {};
      const timeoutRes = await extractAntigravityCli(idInfo, timeoutState, 'piyushk', 900, {
        stateDir: lockStateDir,
        cacheDir,
        waitSec: 1,
        pacingSec: 0,
        execAgy: async () => ({ stdout: tsvFull, stderr: '' }),
      });
      assert.equal(timeoutRes, null, 'flock wait timeout must not be reported as an account error');
      assert.ok(!timeoutState.backoffUntil, 'flock wait timeout must not record an upstream backoff');
    } finally {
      try {
        process.kill(Number(lockHolder));
      } catch {}
    }

    // 12. End-to-end: running the reporter for antigravity (fake agy binary, local FQD stub) opens no
    // connection to googleapis.com and pushes the agy-reported buckets to FQD.
    {
      const e2eHome = join(tmpHome, 'e2e-home');
      const e2eState = join(tmpHome, 'e2e-pool-state');
      mkdirSync(join(e2eHome, '.gemini', 'antigravity-cli'), { recursive: true });
      mkdirSync(e2eState, { recursive: true });
      writeFileSync(
        join(e2eHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
        JSON.stringify({ id_token_email: 'pool@example.com', token: { refresh_token: 'rt-secret', expiry: '2020-01-01T00:00:00Z' } })
      );
      const e2eBin = join(tmpHome, 'e2e-bin');
      mkdirSync(e2eBin, { recursive: true });
      const fakeAgy = join(e2eBin, 'agy');
      writeFileSync(
        fakeAgy,
        [
          '#!/bin/sh',
          'if [ "$1" = "models" ]; then printf "gemini-4-neon-high\\n"; exit 0; fi',
          'printf "Gemini Models\\tWeekly\\t9%%\\t2026-12-13T05:42:15Z\\n"',
          'printf "Claude and GPT models\\t5h\\t85\\t2026-12-11T11:00:00Z\\n"',
          '',
        ].join('\n')
      );
      chmodSync(fakeAgy, 0o755);
      const netLog = join(tmpHome, 'e2e-net.log');
      writeFileSync(netLog, '');
      const preload = join(tmpHome, 'e2e-net-preload.mjs');
      writeFileSync(
        preload,
        [
          "import net from 'node:net';",
          "import { appendFileSync } from 'node:fs';",
          'const orig = net.Socket.prototype.connect;',
          'net.Socket.prototype.connect = function (...args) {',
          "  const o = Array.isArray(args[0]) ? args[0][0] : args[0];",
          "  const host = o && typeof o === 'object' ? String(o.host || o.path || '') : String(args[1] ?? '');",
          '  appendFileSync(process.env.E2E_NET_LOG, host + "\\n");',
          "  if (host === 'googleapis.com' || host.endsWith('.googleapis.com')) throw new Error('Forbidden googleapis.com connection: ' + host);",
          '  return orig.apply(this, args);',
          '};',
          '',
        ].join('\n')
      );

      const http = await import('node:http');
      const pushes: any[] = [];
      const fqd = http.createServer((req, res) => {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          if (req.url === '/api/local/quota') pushes.push(JSON.parse(body));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        });
      });
      await new Promise<void>((r) => fqd.listen(0, '127.0.0.1', () => r()));
      const port = (fqd.address() as any).port;
      try {
        const { execFile } = await import('node:child_process');
        await new Promise<void>((resolveRun, rejectRun) => {
          execFile(
            process.execPath,
            ['--import', preload, join(process.cwd(), 'scripts', 'linux-quota-reporter.mjs'), '--provider', 'antigravity', '--force'],
            {
              env: {
                PATH: `${e2eBin}:${process.env.PATH}`,
                HOME: e2eHome,
                FM_AGY_STATE_DIR: e2eState,
                FM_AGY_PACING_SEC: '0',
                FQD_URL: `http://127.0.0.1:${port}`,
                LOCAL_INGEST_TOKEN: 'test-token',
                E2E_NET_LOG: netLog,
              },
              timeout: 30_000,
            },
            (err) => (err ? rejectRun(err) : resolveRun())
          );
        });
      } finally {
        await new Promise<void>((r) => fqd.close(() => r()));
      }
      const hosts = readFileSync(netLog, 'utf8').split('\n').filter(Boolean);
      assert.ok(hosts.includes('127.0.0.1'), `Expected the FQD push connection to be observed, got ${JSON.stringify(hosts)}`);
      assert.ok(!hosts.some((h) => h === 'googleapis.com' || h.endsWith('.googleapis.com')), `No googleapis.com connection allowed, got ${JSON.stringify(hosts)}`);
      assert.equal(pushes.length, 1);
      assert.equal(pushes[0].provider, 'antigravity');
      assert.equal(pushes[0].status, 'ok');
      assert.deepEqual(
        pushes[0].buckets.map((b: any) => [b.id, b.remainingPct]),
        [
          ['gemini_weekly', 9],
          ['3p_5h', 85],
        ]
      );
    }

    // 13. Subprocess recursion guard check
    const out = execFileSync(process.execPath, [join(process.cwd(), 'scripts', 'linux-quota-reporter.mjs'), '--provider', 'antigravity'], {
      env: { ...process.env, FQD_REPORTER_NO_RECURSE: '1' },
      encoding: 'utf8',
    });
    assert.equal(out, '');

    console.log('✓ All linux_quota_reporter_tests passed!');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevStateDir === undefined) delete process.env.FM_AGY_STATE_DIR;
    else process.env.FM_AGY_STATE_DIR = prevStateDir;
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
