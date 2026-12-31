import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdtempSync, openSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Read a file's permission bits and contents from one open descriptor.
function readModeAndText(path: string): { mode: number; text: string } {
  const fd = openSync(path, 'r');
  try {
    return { mode: fstatSync(fd).mode & 0o777, text: readFileSync(fd, 'utf8') };
  } finally {
    closeSync(fd);
  }
}

async function run() {
  const tmpHome = mkdtempSync(join(tmpdir(), 'fqd-reporter-test-'));
  const stateDir = join(tmpHome, 'pool-state');
  const cacheDir = join(tmpHome, '.cache');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const prevHome = process.env.HOME;
  const prevStateDir = process.env.FQD_AGY_STATE_DIR;
  const prevSharedDir = process.env.FQD_AGY_SHARED_READINGS_DIR;
  const prevUsersFile = process.env.FQD_AGY_USERS_FILE;
  process.env.HOME = tmpHome;
  process.env.FQD_AGY_STATE_DIR = stateDir;
  delete process.env.FQD_AGY_SHARED_READINGS_DIR;
  delete process.env.FQD_AGY_USERS_FILE;

  const mod: any = await import('../scripts/linux-quota-reporter.mjs' as string);
  const {
    parseAgyUsageOutput,
    parseAgyModelsOutput,
    classifyAgyCliError,
    classifyAgyExitTail,
    extractActionUrl,
    extractAntigravityCli,
    getAgyVersion,
    handleCheckOnceEvent,
    inspectLocalIdentity,
    loadConfig,
    openSharedPoolFile,
    parseSseChunk,
    readFreshPoolState,
    readUserOauthMtimeMs,
    resolveAgyStateDir,
    resolveAgyUsersConf,
    resolveSharedReadingsDir,
    runCheckOnceListener,
    runProvider,
    runRecoverBlocked,
    runReportError,
    withAgyLiveLock,
    main,
  } = mod;
  const driverMod: any = await import('../scripts/fqd-agy-recovery-driver.mjs' as string);
  const { loadDriverConfig, runRecoveryTick } = driverMod;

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
    const modelsOut = 'Fetching models...\r\ngemini-2.5-pro\tGemini 2.5 Pro\r\nclaude-opus-5-5-high\r\ngemini-2.5-pro\r\nerror\r\n';
    assert.deepEqual(parseAgyModelsOutput(modelsOut), ['gemini-2.5-pro', 'claude-opus-5-5-high']);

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
      'fqd-worker',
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
    assert.ok(lastLine.endsWith('\tfqd-worker'));

    // 9b. Shared (world-writable) state dir: a planted symlink at the lock path
    // must not be followed, so another local user cannot redirect our writes.
    const symDir = join(tmpHome, 'pool-state-symlink');
    mkdirSync(symDir, { recursive: true });
    const victim = join(tmpHome, 'victim.txt');
    writeFileSync(victim, 'untouched');
    symlinkSync(victim, join(symDir, 'live-query.lock'));
    await assert.rejects(
      withAgyLiveLock('fqd-worker', async () => 'ok', { stateDir: symDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true && err?.code === 'ELOOP'
    );
    assert.equal(readFileSync(victim, 'utf8'), 'untouched');

    // 9c. A non-regular file planted at the lock path (FIFO, directory) is refused without hanging.
    const fifoDir = join(tmpHome, 'pool-state-fifo');
    mkdirSync(fifoDir, { recursive: true });
    execFileSync('mkfifo', [join(fifoDir, 'live-query.lock')]);
    let fifoRan = false;
    await assert.rejects(
      withAgyLiveLock('fqd-worker', async () => (fifoRan = true), { stateDir: fifoDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true
    );
    assert.equal(fifoRan, false);
    const dirLockDir = join(tmpHome, 'pool-state-dirlock');
    mkdirSync(join(dirLockDir, 'live-query.lock'), { recursive: true });
    await assert.rejects(
      withAgyLiveLock('fqd-worker', async () => 'ok', { stateDir: dirLockDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true
    );

    // 9d. A symlinked state dir, or a shared writable dir without the sticky bit, is refused.
    const realDir = join(tmpHome, 'pool-state-real');
    mkdirSync(realDir, { recursive: true });
    const linkDir = join(tmpHome, 'pool-state-link');
    symlinkSync(realDir, linkDir);
    await assert.rejects(
      withAgyLiveLock('fqd-worker', async () => 'ok', { stateDir: linkDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true && err?.code === 'ENOTDIR'
    );
    const openDir = join(tmpHome, 'pool-state-nosticky');
    mkdirSync(openDir, { recursive: true });
    chmodSync(openDir, 0o777);
    await assert.rejects(
      withAgyLiveLock('fqd-worker', async () => 'ok', { stateDir: openDir, pacingSec: 0, waitSec: 1 }),
      (err: any) => err?.localFailure === true && err?.code === 'EPERM'
    );

    // 9e. A sticky shared dir (mode 1777) acquires normally, never chmods lock files,
    // and still paces after another user's query.
    const stickyDir = join(tmpHome, 'pool-state-sticky');
    mkdirSync(stickyDir, { recursive: true });
    chmodSync(stickyDir, 0o1777);
    writeFileSync(join(stickyDir, 'last-live-query'), `${Math.floor(Date.now() / 1000) - 45}\totheruser\n`);
    const stickySleeps: number[] = [];
    const stickyRes = await withAgyLiveLock('fqd-worker', async () => 'acquired', {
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
    assert.equal(lockStat.mode & 0o777, 0o600, 'reporter must never chmod lock files to 0666');
    assert.ok(readFileSync(join(stickyDir, 'last-live-query'), 'utf8').endsWith('\tfqd-worker\n'));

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
        join(stateDir, 'fqd-worker.state.json'),
        JSON.stringify({
          user: 'fqd-worker',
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
        join(stateDir, 'fqd-worker.models.json'),
        JSON.stringify({ user: 'fqd-worker', fetched_at: nowSec - 60, models: ['gemini-2.5-pro', 'gemini-2.5-flash'] })
      );

      // When FQD_AGY_SHARED_READINGS_DIR is unset (default), external <user>.state.json is ignored
      // and the reporter runs agy -p /usage (under lock) using only its own cache.
      assert.equal(readFreshPoolState('fqd-worker', 900), null);
      const unsetCacheDir = join(tmpHome, 'unset-cache');
      mkdirSync(unsetCacheDir, { recursive: true });
      const unsetCalls: string[][] = [];
      const resUnsetShared = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, {
        stateDir,
        cacheDir: unsetCacheDir,
        withLock: async (_u: string, fn: () => Promise<any>) => fn(),
        execAgy: async (args: string[]) => {
          unsetCalls.push(args);
          if (args[0] === 'models') return { stdout: 'gemini-2.5-pro\n', stderr: '' };
          return { stdout: tsvFull, stderr: '' };
        },
      });
      assert.deepEqual(unsetCalls, [['-p', '/usage'], ['models']]);
      assert.equal(resUnsetShared.status, 'ok');
      assert.deepEqual(resUnsetShared.availableModels, ['gemini-2.5-pro']);

      // When sharedReadingsDir is explicitly configured, fresh <user>.state.json + <user>.models.json skip calling agy
      let agyCalls = 0;
      const resFromPool = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, {
        stateDir,
        sharedReadingsDir: stateDir,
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
      assert.deepEqual(resFromPool.availableModels, ['gemini-2.5-pro', 'gemini-2.5-flash']);

      // When pool state is stale, extractAntigravityCli runs agy -p /usage (under lock) even if token expiry is in the past
      rmSync(join(stateDir, 'fqd-worker.state.json'));
      const calls: string[][] = [];
      const resFromCli = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, {
        stateDir,
        sharedReadingsDir: stateDir,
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
      const errRes = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, {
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
          join(stateDir, 'fqd-worker.state.json'),
          JSON.stringify({
            user: 'fqd-worker',
            quota: { 'Gemini Models': { weekly_pct: 7, weekly_reset: '2026-12-13T05:42:15Z', five_hour_pct: 86, five_hour_reset: '2026-12-11T07:55:33Z', checked_at: poolCheckedAt } },
          })
        );
      writePoolState();
      let carryAgyCalls = 0;
      const carryOpts = {
        stateDir,
        sharedReadingsDir: stateDir,
        cacheDir,
        execAgy: async () => {
          carryAgyCalls++;
          return { stdout: '', stderr: '' };
        },
      };
      const carryRes = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, carryOpts);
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
      const staleCarry = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, carryOpts);
      writeFileSync(
        rawCacheFile,
        JSON.stringify({
          ...cachedRaw,
          fetchedAt: new Date(Date.now() - 4 * 3600_000).toISOString(),
          rawUsage: 'Claude and GPT models\t5h\t40%\t\n',
        })
      );
      const recentCarry = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, carryOpts);
      assert.equal(recentCarry.buckets.find((b: any) => b.id === '3p_5h').remainingPct, null);
      const stale3p5h = staleCarry.buckets.find((b: any) => b.id === '3p_5h');
      assert.equal(stale3p5h.remainingPct, null);
      assert.equal(stale3p5h.usedPct, null);
      assert.equal(staleCarry.buckets.find((b: any) => b.id === '3p_weekly').remainingPct, 60);

      // A cache written for a different account is never carried forward
      writeFileSync(rawCacheFile, JSON.stringify({ ...cachedRaw, email: 'someone-else@example.com' }));
      const otherAcct = await extractAntigravityCli(idInfo, {}, 'fqd-worker', 900, carryOpts);
      assert.deepEqual(otherAcct.buckets.map((b: any) => b.id), ['gemini_weekly', 'gemini_5h']);
      rmSync(join(stateDir, 'fqd-worker.state.json'));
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
      const eaccesRes = await extractAntigravityCli(idInfo, eaccesState, 'fqd-worker', 900, {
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
      const timeoutRes = await extractAntigravityCli(idInfo, timeoutState, 'fqd-worker', 900, {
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
          'if [ "$1" = "models" ]; then printf "gemini-2.5-pro\\n"; exit 0; fi',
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
                FQD_AGY_STATE_DIR: e2eState,
                FQD_AGY_PACING_SEC: '0',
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

    // 14. Real TUI fixtures (N1, N4, m-g)
    const sanitizeTui = (raw: string) =>
      raw
        .replace(/\r/g, '')
        .replace(/\x1B\]8;[^;]*;([^\x07\x1B]*)(?:\x07|\x1B\\)/g, ' $1 ')
        .replace(/\x1B\][^\x07]*(?:\x07|\x1B\\)/g, '')
        .replace(/\x1B\[[0-9;?<>=]*[ -/]*[@-~]/g, '')
        .replace(/\x1B[@-Z\\-_]/g, '');

    for (const fixName of ['GLDMES.log', '4lpoXl.log', 'phyTFn.log']) {
      const rawFix = readFileSync(join(process.cwd(), 'tests/fixtures/agy-tui', fixName), 'utf8');
      const res = classifyAgyExitTail(sanitizeTui(rawFix), { interactive: true });
      assert.equal(res.status, 'needs_verification', `${fixName} should classify as needs_verification`);
      assert.ok(
        res.actionUrl && res.actionUrl.startsWith('https://accounts.google.com/v3/signin/continue'),
        `${fixName} should extract Google continue URL`
      );
    }

    const permIneligibleTui = [
      'Gemini Hydrogen · medium⚠ Eligibility Check',
      '  ⎿  Eligibility check failed: This account is not eligible for Antigravity.',
    ].join('\n');
    const permRes = classifyAgyExitTail(permIneligibleTui, { interactive: true });
    assert.equal(permRes.status, 'quarantined');
    assert.equal(permRes.kind, 'ineligible');

    const healthyQuote = readFileSync(join(process.cwd(), 'tests/fixtures/agy-tui/healthy-quote.log'), 'utf8');
    // Note: in healthy-quote.log, the worker is quoting the error mid-log; non-interactive tail ends with "Done! All tests passed cleanly."
    assert.equal(classifyAgyExitTail(healthyQuote, { interactive: false }).status, 'error');
    // Spec §2.1 N1: a healthy worker quoting the eligibility error returns `error` in interactive mode too.
    assert.equal(classifyAgyExitTail(healthyQuote, { interactive: true }).status, 'error');
    // A healthy interactive session whose worker later prints a real refusal log (after agy's
    // prompt footer is redrawn for the first turn) must not be flagged either.
    const healthySession = [
      '? for shortcuts\t\t  Gemini Hydrogen (Medium)',
      '/home/worker/repo',
      '',
      '? for shortcutsGemini Hydrogen · medium',
      sanitizeTui(readFileSync(join(process.cwd(), 'tests/fixtures/agy-tui/GLDMES.log'), 'utf8')),
    ].join('\n');
    assert.equal(classifyAgyExitTail(healthySession, { interactive: true }).status, 'error');
    // The matched refusal block (not the log head) is the reason text.
    const gldmesRes = classifyAgyExitTail(
      sanitizeTui(readFileSync(join(process.cwd(), 'tests/fixtures/agy-tui/GLDMES.log'), 'utf8')),
      { interactive: true }
    );
    assert.ok(gldmesRes.reason.startsWith('⎿ Eligibility check failed:'), `reason was: ${gldmesRes.reason}`);
    assert.ok(/Verify your account to continue/.test(gldmesRes.reason));
    assert.ok(!/Script started|sudo/.test(gldmesRes.reason));

    // 15. classifyAgyExitTail non-interactive strictness (B1, m2, m3, m-a, m-b, m-c)
    const nonInteractiveFalsePositives = [
      'GET /admin returns 403 Forbidden',
      'Added reauth_required handling',
      'curl: 401 Unauthorized',
      'treat TOS_VIOLATION and PERMISSION_DENIED',
      'Here is the fixture:\nError: VALIDATION_REQUIRED https://accounts.google.com/x\nDone.',
      'rpc error: code = Unauthenticated',
      'Error 403: User Rate Limit Exceeded',
      '429 RESOURCE_EXHAUSTED ... got 403',
    ];
    for (const sample of nonInteractiveFalsePositives) {
      assert.equal(classifyAgyExitTail(sample, { interactive: false }).status, 'error', `should ignore: ${sample}`);
    }

    const evilUrlRes = classifyAgyExitTail('Error: VALIDATION_REQUIRED https://evil.example.com/phish', { interactive: false });
    assert.equal(evilUrlRes.status, 'needs_verification');
    assert.equal(evilUrlRes.actionUrl, null);

    assert.equal(
      extractActionUrl('https://accounts.google.com/v3/signin/continue?plt=1\x07trailing'),
      'https://accounts.google.com/v3/signin/continue?plt=1'
    );
    assert.equal(
      classifyAgyExitTail('Eligibility check failed: 127.0.0.1:503 VERIFY_ME VALIDATION_REQUIRED', { interactive: false }).status,
      'needs_verification'
    );
    assert.equal(
      classifyAgyExitTail('Eligibility check failed: 503 service unavailable', { interactive: false }).status,
      'error'
    );

    // 16. classifyAgyCliError upgrades (B1, N1, m1)
    assert.equal(classifyAgyCliError('Error 403: User Rate Limit Exceeded').status, 'rate_limited');
    assert.equal(classifyAgyCliError('429 RESOURCE_EXHAUSTED ... 403').status, 'rate_limited');
    const ineligCli = classifyAgyCliError('Eligibility check failed: This account is not eligible for Antigravity.');
    assert.equal(ineligCli.status, 'quarantined');
    assert.equal(ineligCli.kind, 'ineligible');
    assert.equal(classifyAgyCliError('Verify your account to\n continue.').status, 'needs_verification');

    // 17. --report-error standalone path (B4, M5, N6)
    const poolConf = join(tmpHome, 'gpro-pool.conf');
    writeFileSync(poolConf, 'worker1\nworker2\n', 'utf8');
    let postedBody: any = null;
    const rcReportOk = await runReportError({
      provider: 'antigravity',
      linuxUser: 'worker1',
      interactive: false,
      message: 'Error: VALIDATION_REQUIRED https://accounts.google.com/v3/signin/continue?plt=x',
      poolConfPath: poolConf,
      cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      postFn: async (_url: string, _tok: string, body: any) => {
        postedBody = body;
        return { ok: true, status: 200, json: { status: body.status } };
      },
    });
    assert.equal(rcReportOk, 0);
    assert.equal(postedBody.status, 'needs_verification');
    assert.equal(postedBody.actionUrl, 'https://accounts.google.com/v3/signin/continue?plt=x');

    // Interactive report stores the refusal block as errorMessage, not the script(1)/sudo log head.
    let interactiveBody: any = null;
    const rcInteractive = await runReportError({
      provider: 'antigravity',
      linuxUser: 'worker1',
      interactive: true,
      message: sanitizeTui(readFileSync(join(process.cwd(), 'tests/fixtures/agy-tui/phyTFn.log'), 'utf8')),
      poolConfPath: poolConf,
      cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      postFn: async (_url: string, _tok: string, body: any) => {
        interactiveBody = body;
        return { ok: true, status: 200, json: { status: body.status } };
      },
    });
    assert.equal(rcInteractive, 0);
    assert.equal(interactiveBody.status, 'needs_verification');
    assert.ok(/Verify your account to continue/.test(interactiveBody.errorMessage));
    assert.ok(!/Script started|sudo/.test(interactiveBody.errorMessage));
    assert.ok(interactiveBody.errorMessage.length <= 300);

    // Mismatched server response exits non-zero (B4)
    const rcReportMismatch = await runReportError({
      provider: 'antigravity',
      linuxUser: 'worker1',
      interactive: false,
      message: 'Error: VALIDATION_REQUIRED',
      poolConfPath: poolConf,
      cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      postFn: async () => ({ ok: true, status: 200, json: { status: 'ok' } }),
    });
    assert.equal(rcReportMismatch, 1);

    // Invalid user / non-pool user rejected
    assert.equal(
      await runReportError({ provider: 'antigravity', linuxUser: 'BAD USER', message: 'Error: VALIDATION_REQUIRED', poolConfPath: poolConf }),
      1
    );
    assert.equal(
      await runReportError({ provider: 'antigravity', linuxUser: 'outsider', message: 'Error: VALIDATION_REQUIRED', poolConfPath: poolConf }),
      1
    );

    // reauth_required credMtimeMs via stubbed getent + sudo/stat (N6)
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const stubExecSync = (cmd: string, cmdArgs: string[]) => {
      calls.push({ cmd, args: cmdArgs });
      if (cmd === 'getent') return 'worker1:x:1001:1001::/home/pool/worker1:/bin/bash\n';
      if (cmd === 'sudo') return '1700000000\n';
      return '';
    };
    let reauthBody: any = null;
    const rcReauth = await runReportError({
      provider: 'antigravity',
      linuxUser: 'worker1',
      interactive: false,
      message: 'Error: invalid_grant',
      poolConfPath: poolConf,
      execSyncFn: stubExecSync,
      cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      postFn: async (_u: string, _t: string, body: any) => {
        reauthBody = body;
        return { ok: true, status: 200, json: { status: body.status } };
      },
    });
    assert.equal(rcReauth, 0);
    assert.equal(reauthBody.credMtimeMs, 1700000000 * 1000);
    assert.ok(calls.some((c) => c.cmd === 'sudo' && c.args.includes('/home/pool/worker1/.gemini/antigravity-cli/antigravity-oauth-token')));

    // 18. --recover-blocked & recovery driver (M3, M4, M6, N3, N6, N7, m6, m-e)
    const emptyLockDir = join(tmpHome, 'missing-locks');
    mkdirSync(emptyLockDir, { recursive: true });
    assert.equal(
      await runRecoverBlocked({
        provider: 'antigravity',
        stateDir: emptyLockDir,
        cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      }),
      20,
      'missing lock files fail closed with exit 20'
    );

    // Valid lock pre-flight + clean recovery -> exit 0 with recoveryProbe: true
    const goodLockDir = join(tmpHome, 'good-locks');
    mkdirSync(goodLockDir, { recursive: true, mode: 0o755 });
    writeFileSync(join(goodLockDir, 'live-query.lock'), '', { mode: 0o660 });
    writeFileSync(join(goodLockDir, 'last-live-query'), '0\n', { mode: 0o660 });
    // Set modes explicitly: writeFileSync's mode is filtered by the process umask (022 on CI).
    chmodSync(goodLockDir, 0o755);
    chmodSync(join(goodLockDir, 'live-query.lock'), 0o660);
    chmodSync(join(goodLockDir, 'last-live-query'), 0o660);
    const fd0660 = openSharedPoolFile(join(goodLockDir, 'live-query.lock'), 2 /* O_RDWR */);
    closeSync(fd0660);
    assert.equal(
      lstatSync(join(goodLockDir, 'live-query.lock')).mode & 0o777,
      0o660,
      '0660 preserved in 0755 dir'
    );

    let recoverPost: any = null;
    const rcRecOk = await runRecoverBlocked({
      provider: 'antigravity',
      linuxUser: 'worker1',
      stateDir: goodLockDir,
      withLock: async (_u: string, fn: any) => fn(),
      execAgy: async () => ({ stdout: 'Gemini Models\tWeekly\t90%\t2026-12-25T00:00:00Z\n', stderr: '' }),
      cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      postFn: async (_u: string, _t: string, body: any) => {
        recoverPost = body;
        return { ok: true, status: 200, json: { status: body.status } };
      },
    });
    assert.equal(rcRecOk, 0);
    assert.equal(recoverPost.recoveryProbe, true);
    assert.equal(recoverPost.status, 'ok');

    // Still blocked same kind -> exit 10; escalated -> exit 11
    const rcRecSame = await runRecoverBlocked({
      provider: 'antigravity',
      linuxUser: 'worker1',
      priorStatus: 'needs_verification',
      stateDir: goodLockDir,
      withLock: async (_u: string, fn: any) => fn(),
      execAgy: async () => {
        throw new Error('VALIDATION_REQUIRED');
      },
      cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      postFn: async (_u: string, _t: string, body: any) => ({ ok: true, status: 200, json: { status: body.status } }),
    });
    assert.equal(rcRecSame, 10);

    const rcRecEsc = await runRecoverBlocked({
      provider: 'antigravity',
      linuxUser: 'worker1',
      priorStatus: 'needs_verification',
      stateDir: goodLockDir,
      withLock: async (_u: string, fn: any) => fn(),
      execAgy: async () => {
        throw new Error('TOS_VIOLATION');
      },
      cfg: { baseUrl: 'http://127.0.0.1:1', hostLabel: 'h', token: 'tok', caCertPath: '' },
      postFn: async (_u: string, _t: string, body: any) => ({ ok: true, status: 200, json: { status: body.status } }),
    });
    assert.equal(rcRecEsc, 11);

    // Driver tick: picks 1 due user, skips paused/hold, handles 10 (backoff), 20 (no backoff), 7d stop, and ok reset
    const recPath = join(tmpHome, 'recovery.json');
    const t0 = 1_700_000_000_000;
    const tick1 = await runRecoveryTick({
      poolConfPath: poolConf,
      recoveryPath: recPath,
      now: t0,
      jitterFn: (sec: number) => sec * 1000,
      fetchQuotaFn: async () => ({
        accounts: [
          { linuxUser: 'worker1', isActive: true, status: 'needs_verification', hold: null },
          { linuxUser: 'worker2', isActive: false, status: 'needs_verification', hold: null },
        ],
      }),
      probeFn: () => ({ code: 10, stderr: '' }),
    });
    assert.equal(tick1.probedUser, 'worker1');
    const st1 = JSON.parse(readFileSync(recPath, 'utf8'));
    assert.equal(st1.worker1.attempts, 1);
    assert.equal(st1.worker1.firstBlockedAt, t0);
    assert.equal(st1.worker1.nextProbeAt, t0 + 1800_000);
    assert.equal(st1.worker2, undefined, 'paused/inactive user skipped');

    // Exit 20 does not advance attempts or nextProbeAt
    const tickSkip = await runRecoveryTick({
      poolConfPath: poolConf,
      recoveryPath: recPath,
      now: t0 + 1800_000,
      jitterFn: (sec: number) => sec * 1000,
      fetchQuotaFn: async () => ({
        accounts: [{ linuxUser: 'worker1', isActive: true, status: 'needs_verification', hold: null }],
      }),
      probeFn: () => ({ code: 20, stderr: '' }),
    });
    assert.equal(tickSkip.probedUser, 'worker1');
    const stSkip = JSON.parse(readFileSync(recPath, 'utf8'));
    assert.equal(stSkip.worker1.attempts, 1);

    // >7d stops probing (exhausted7d)
    const tick7d = await runRecoveryTick({
      poolConfPath: poolConf,
      recoveryPath: recPath,
      now: t0 + 8 * 86400_000,
      jitterFn: (sec: number) => sec * 1000,
      fetchQuotaFn: async () => ({
        accounts: [{ linuxUser: 'worker1', isActive: true, status: 'needs_verification', hold: null }],
      }),
      probeFn: () => {
        throw new Error('should not probe after 7d');
      },
      logFn: () => {},
    });
    assert.equal(tick7d.probedUser, null);
    const st7d = JSON.parse(readFileSync(recPath, 'utf8'));
    assert.equal(st7d.worker1.exhausted7d, true);

    // FQD ok resets exhausted7d
    await runRecoveryTick({
      poolConfPath: poolConf,
      recoveryPath: recPath,
      now: t0 + 8 * 86400_000 + 1000,
      fetchQuotaFn: async () => ({
        accounts: [{ linuxUser: 'worker1', isActive: true, status: 'ok', hold: null }],
      }),
    });
    const stCleared = JSON.parse(readFileSync(recPath, 'utf8'));
    assert.equal(stCleared.worker1.exhausted7d, false);

    // Driver config loading: matches FQD host conventions (8795 default, env/json files, URL suffix strip, CA fallback)
    const driverEnvKeys = ['FQD_URL', 'FQD_HOST_LABEL', 'LINUX_HOST', 'FQD_CA_CERT', 'NODE_EXTRA_CA_CERTS'] as const;
    const savedEnv: Record<string, string | undefined> = {};
    for (const k of driverEnvKeys) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    try {
      const fqdCfgDir = join(tmpHome, '.config', 'fqd');
      mkdirSync(fqdCfgDir, { recursive: true });
      const testSysOpts = {
        systemEnvPath: join(fqdCfgDir, 'no-system.env'),
        systemCaPath: join(fqdCfgDir, 'no-system.crt'),
      };
      const defaultCfg = loadDriverConfig(testSysOpts);
      assert.equal(defaultCfg.baseUrl, 'http://127.0.0.1:8795');

      const autoCaPath = join(fqdCfgDir, 'caddy-root.crt');
      writeFileSync(autoCaPath, '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----\n');
      writeFileSync(
        join(fqdCfgDir, 'ingest.env'),
        'FQD_URL="https://fqd.example.test:8443/api/local/quota/"\nLINUX_HOST="pool-host-1"\n'
      );
      const envFileCfg = loadDriverConfig(testSysOpts);
      assert.equal(envFileCfg.baseUrl, 'https://fqd.example.test:8443');
      assert.equal(envFileCfg.hostLabel, 'pool-host-1');
      assert.equal(envFileCfg.caCertPath, autoCaPath);

      writeFileSync(
        join(fqdCfgDir, 'reporter.json'),
        JSON.stringify({
          FQD_URL: 'https://fqd.json.local/api/local/usage',
          FQD_HOST_LABEL: 'json-host',
        })
      );
      const jsonFileCfg = loadDriverConfig(testSysOpts);
      assert.equal(jsonFileCfg.baseUrl, 'https://fqd.json.local');
      assert.equal(jsonFileCfg.hostLabel, 'json-host');

      process.env.FQD_URL = 'https://env.override.local/api/local/quota';
      process.env.FQD_HOST_LABEL = 'env-override-host';
      process.env.NODE_EXTRA_CA_CERTS = '/etc/passwd';
      const envOverrideCfg = loadDriverConfig(testSysOpts);
      assert.equal(envOverrideCfg.baseUrl, 'https://env.override.local');
      assert.equal(envOverrideCfg.hostLabel, 'env-override-host');
      assert.equal(envOverrideCfg.caCertPath, '', 'disallowed CA path rejected');
    } finally {
      for (const k of driverEnvKeys) {
        const v = savedEnv[k];
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // 19. FQD-owned paths, agy-lock.conf, and setup-linux-reporter.sh idempotency
    {
      const cfgEtcDir = join(tmpHome, 'etc-fqd');
      const cfgBinDir = join(tmpHome, 'usr-local-bin');
      const customStateDir = join(tmpHome, 'var-lib-fqd-agy');
      mkdirSync(cfgEtcDir, { recursive: true });
      mkdirSync(cfgBinDir, { recursive: true });

      const setupRes1 = execFileSync(
        'bash',
        [
          join(process.cwd(), 'scripts', 'setup-linux-reporter.sh'),
          '--fqd-url',
          'https://fqd.example.test',
          '--token',
          'tok-secret-123',
          '--linux-host',
          'host-1',
          '--state-dir',
          customStateDir,
          '--users',
          'worker1, worker2',
        ],
        {
          env: {
            ...process.env,
            FQD_SETUP_TEST_MODE: '1',
            FQD_SETUP_ETC_DIR: cfgEtcDir,
            FQD_SETUP_BIN_DIR: cfgBinDir,
          },
          encoding: 'utf8',
        }
      );
      assert.ok(setupRes1.includes('agy-lock.conf'));

      assert.equal(lstatSync(customStateDir).mode & 0o7777, 0o2770, 'state dir must be mode 2770');
      assert.equal(lstatSync(join(customStateDir, 'live-query.lock')).mode & 0o777, 0o660);
      assert.equal(lstatSync(join(customStateDir, 'last-live-query')).mode & 0o777, 0o660);

      const lockConfPath = join(cfgEtcDir, 'agy-lock.conf');
      const { mode: lockConfMode, text: lockConfText } = readModeAndText(lockConfPath);
      assert.equal(lockConfMode, 0o644);
      assert.equal(lockConfText, `FQD_AGY_STATE_DIR=${customStateDir}\n`);
      assert.ok(!lockConfText.includes('tok-secret-123'), 'agy-lock.conf must not contain ingest token');

      const usersConfPath = join(cfgEtcDir, 'agy-users.conf');
      const usersConf = readModeAndText(usersConfPath);
      assert.equal(usersConf.mode, 0o644);
      assert.ok(usersConf.text.includes('worker1\nworker2\n'));

      // Idempotency: preserve existing last-live-query content across re-runs
      writeFileSync(join(customStateDir, 'last-live-query'), '1700000000\tworker1\n');
      chmodSync(join(customStateDir, 'last-live-query'), 0o600);
      execFileSync(
        'bash',
        [
          join(process.cwd(), 'scripts', 'setup-linux-reporter.sh'),
          '--fqd-url',
          'https://fqd.example.test',
          '--token',
          'tok-secret-123',
          '--state-dir',
          customStateDir,
          '--users',
          'worker1,worker2',
        ],
        {
          env: {
            ...process.env,
            FQD_SETUP_TEST_MODE: '1',
            FQD_SETUP_ETC_DIR: cfgEtcDir,
            FQD_SETUP_BIN_DIR: cfgBinDir,
          },
          encoding: 'utf8',
        }
      );
      assert.equal(readFileSync(join(customStateDir, 'last-live-query'), 'utf8'), '1700000000\tworker1\n');
      assert.equal(lstatSync(join(customStateDir, 'last-live-query')).mode & 0o777, 0o660);

      // Reject --state-dir // and strip multiple trailing slashes
      assert.throws(
        () =>
          execFileSync(
            'bash',
            [
              join(process.cwd(), 'scripts', 'setup-linux-reporter.sh'),
              '--fqd-url',
              'https://fqd.example.test',
              '--token',
              'tok-secret-123',
              '--state-dir',
              '//',
            ],
            {
              env: {
                ...process.env,
                FQD_SETUP_TEST_MODE: '1',
                FQD_SETUP_ETC_DIR: cfgEtcDir,
                FQD_SETUP_BIN_DIR: cfgBinDir,
              },
              encoding: 'utf8',
              stdio: 'pipe',
            }
          ),
        /non-root absolute path/
      );

      execFileSync(
        'bash',
        [
          join(process.cwd(), 'scripts', 'setup-linux-reporter.sh'),
          '--fqd-url',
          'https://fqd.example.test',
          '--token',
          'tok-secret-123',
          '--state-dir',
          `${customStateDir}///`,
          '--users',
          'worker1,worker2',
        ],
        {
          env: {
            ...process.env,
            FQD_SETUP_TEST_MODE: '1',
            FQD_SETUP_ETC_DIR: cfgEtcDir,
            FQD_SETUP_BIN_DIR: cfgBinDir,
          },
          encoding: 'utf8',
        }
      );
      assert.equal(readModeAndText(lockConfPath).text, `FQD_AGY_STATE_DIR=${customStateDir}\n`);

      // loadConfig reads agy-lock.conf when FQD_AGY_STATE_DIR env is unset, and ignores FM_AGY_STATE_DIR
      const savedEnv = {
        FQD_AGY_STATE_DIR: process.env.FQD_AGY_STATE_DIR,
        FM_AGY_STATE_DIR: process.env.FM_AGY_STATE_DIR,
        FQD_AGY_SHARED_READINGS_DIR: process.env.FQD_AGY_SHARED_READINGS_DIR,
        FQD_AGY_PACING_SEC: process.env.FQD_AGY_PACING_SEC,
        FQD_AGY_LIVE_TIMEOUT_MS: process.env.FQD_AGY_LIVE_TIMEOUT_MS,
      };
      try {
        delete process.env.FQD_AGY_STATE_DIR;
        delete process.env.FQD_AGY_SHARED_READINGS_DIR;
        process.env.FM_AGY_STATE_DIR = '/var/lib/fqd/agy-pool';
        process.env.FQD_AGY_PACING_SEC = '   ';
        process.env.FQD_AGY_LIVE_TIMEOUT_MS = '45000';
        const lockCfg = loadConfig({
          lockConfPath,
          systemEnvPath: join(cfgEtcDir, 'reporter.env'),
        });
        assert.equal(resolveAgyStateDir(lockCfg), customStateDir);
        assert.equal(resolveSharedReadingsDir(lockCfg), '');
        assert.equal(resolveAgyUsersConf({ agyUsersFile: '' }), '/etc/fqd/agy-users.conf');
        assert.equal(resolveAgyStateDir({ agyStateDir: '' }), '/var/lib/fqd/agy');
        assert.equal(lockCfg.agyPacingSec, 60, 'whitespace FQD_AGY_PACING_SEC must fall back to 60');
        assert.equal(lockCfg.agyLiveTimeoutMs, 45000);

        process.env.FQD_AGY_PACING_SEC = '-5';
        assert.equal(
          loadConfig({ lockConfPath, systemEnvPath: join(cfgEtcDir, 'reporter.env') }).agyPacingSec,
          60,
          'negative FQD_AGY_PACING_SEC must fall back to 60'
        );

        // Recovery driver reads FQD_AGY_STATE_DIR from lockConfPath and uses it in runRecoveryTick
        const drvLockConf = join(tmpHome, '.config', 'fqd', 'driver-agy-lock.conf');
        const drvStateDir = join(tmpHome, 'driver-custom-state');
        const drvUsersConf = join(tmpHome, 'driver-users.conf');
        mkdirSync(drvStateDir, { recursive: true });
        writeFileSync(drvLockConf, `FQD_AGY_STATE_DIR=${drvStateDir}\n`);
        writeFileSync(drvUsersConf, 'worker1\n');
        process.env.FQD_AGY_USERS_FILE = drvUsersConf;
        const drvCfg = loadDriverConfig({
          lockConfPath: drvLockConf,
          systemEnvPath: join(tmpHome, '.config', 'fqd', 'no-system.env'),
          systemCaPath: join(tmpHome, '.config', 'fqd', 'no-system.crt'),
        });
        assert.equal(drvCfg.agyStateDir, drvStateDir);
        assert.equal(drvCfg.agyUsersFile, drvUsersConf);
        await runRecoveryTick({
          cfg: drvCfg,
          now: 1_700_000_000_000,
          fetchQuotaFn: async () => ({
            accounts: [{ linuxUser: 'worker1', status: 'needs_verification', isActive: true }],
          }),
          probeFn: () => ({ code: 0, stderr: '' }),
        });
        const drvRecovery = JSON.parse(readFileSync(join(drvStateDir, 'recovery.json'), 'utf8'));
        assert.equal(drvRecovery.worker1.lastClearedAt, 1_700_000_000_000);
      } finally {
        if (savedEnv.FQD_AGY_STATE_DIR === undefined) delete process.env.FQD_AGY_STATE_DIR;
        else process.env.FQD_AGY_STATE_DIR = savedEnv.FQD_AGY_STATE_DIR;
        if (savedEnv.FM_AGY_STATE_DIR === undefined) delete process.env.FM_AGY_STATE_DIR;
        else process.env.FM_AGY_STATE_DIR = savedEnv.FM_AGY_STATE_DIR;
        if (savedEnv.FQD_AGY_SHARED_READINGS_DIR === undefined) delete process.env.FQD_AGY_SHARED_READINGS_DIR;
        else process.env.FQD_AGY_SHARED_READINGS_DIR = savedEnv.FQD_AGY_SHARED_READINGS_DIR;
        if (savedEnv.FQD_AGY_PACING_SEC === undefined) delete process.env.FQD_AGY_PACING_SEC;
        else process.env.FQD_AGY_PACING_SEC = savedEnv.FQD_AGY_PACING_SEC;
        if (savedEnv.FQD_AGY_LIVE_TIMEOUT_MS === undefined) delete process.env.FQD_AGY_LIVE_TIMEOUT_MS;
        else process.env.FQD_AGY_LIVE_TIMEOUT_MS = savedEnv.FQD_AGY_LIVE_TIMEOUT_MS;
        delete process.env.FQD_AGY_USERS_FILE;
      }
    }

    // Check-once SSE parser, event handler, listener, recoveryProbe flag, and setup-linux-reporter.sh systemd units
    {
      const events: Array<{ event: string; data: string }> = [];
      let buf = '';
      buf = parseSseChunk(buf, ': keepalive\n\nevent: ready\ndata: {"linuxHost":"h1"}\n\nevent: check-once\n', (ev: any) => events.push(ev));
      assert.equal(events.length, 1);
      assert.equal(events[0].event, 'ready');
      buf = parseSseChunk(buf, 'data: {"linuxUser":"worker1","provider":"antigravity"}\n\n', (ev: any) => events.push(ev));
      assert.equal(events.length, 2);
      assert.equal(events[1].event, 'check-once');
      assert.equal(buf, '');

      const triggered: string[] = [];
      const allowed = new Set(['worker1']);
      assert.equal(
        handleCheckOnceEvent(
          { provider: 'antigravity', linuxHost: 'h1', linuxUser: 'worker1' },
          { hostLabel: 'h1', allowedUsers: allowed, triggerFn: (u: string) => triggered.push(u) }
        ),
        true
      );
      assert.equal(
        handleCheckOnceEvent(
          { provider: 'antigravity', linuxHost: 'h1', linuxUser: 'root' },
          { hostLabel: 'h1', allowedUsers: allowed, triggerFn: (u: string) => triggered.push(u) }
        ),
        false
      );
      assert.equal(
        handleCheckOnceEvent(
          { provider: 'claude', linuxHost: 'h1', linuxUser: 'worker1' },
          { hostLabel: 'h1', allowedUsers: allowed, triggerFn: (u: string) => triggered.push(u) }
        ),
        false
      );
      assert.equal(
        handleCheckOnceEvent(
          { provider: 'antigravity', linuxHost: 'other-host', linuxUser: 'worker1' },
          { hostLabel: 'h1', allowedUsers: allowed, triggerFn: (u: string) => triggered.push(u) }
        ),
        false
      );
      assert.equal(
        handleCheckOnceEvent(
          { provider: 'antigravity', linuxHost: 'h1', linuxUser: 'root' },
          { hostLabel: 'h1', allowedUsers: null as any, triggerFn: (u: string) => triggered.push(u) }
        ),
        false
      );
      assert.equal(
        handleCheckOnceEvent(
          { provider: 'antigravity', linuxHost: 'h1', linuxUser: 'worker1' },
          { hostLabel: 'h1', allowedUsers: new Set<string>(), triggerFn: (u: string) => triggered.push(u) }
        ),
        false
      );
      assert.deepEqual(triggered, ['worker1']);

      // runCheckOnceListener connects to SSE stream and triggers unit on check-once event
      const usersConfPath = join(tmpHome, 'agy-users.conf');
      writeFileSync(usersConfPath, 'worker1\n', 'utf8');
      const sseServer = createServer((req, res) => {
        if (req.url?.startsWith('/api/local/check-requests/stream')) {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('event: ready\ndata: {"linuxHost":"h1"}\n\n');
          res.write('event: check-once\ndata: {"provider":"antigravity","linuxHost":"h1","linuxUser":"worker1"}\n\n');
          req.on('close', () => res.end());
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => sseServer.listen(0, '127.0.0.1', r));
      const ssePort = (sseServer.address() as AddressInfo).port;
      const abortCtrl = new AbortController();
      const listenerTriggered: string[] = [];
      try {
        await runCheckOnceListener({
          cfg: {
            baseUrl: `http://127.0.0.1:${ssePort}`,
            token: 'test-token',
            hostLabel: 'h1',
            caCertPath: '',
          },
          usersFile: usersConfPath,
          signal: abortCtrl.signal,
          triggerFn: (u: string) => {
            listenerTriggered.push(u);
            abortCtrl.abort();
          },
        });
        assert.deepEqual(listenerTriggered, ['worker1']);
      } finally {
        abortCtrl.abort();
        sseServer.closeAllConnections?.();
        await new Promise<void>((r) => sseServer.close(() => r()));
      }

      // runCheckOnceListener fails closed when usersFile is missing and reconnects on inactivity timeout
      let idleConnCount = 0;
      const idleAbort = new AbortController();
      const idleTriggered: string[] = [];
      const idleServer = createServer((req, res) => {
        if (req.url?.startsWith('/api/local/check-requests/stream')) {
          idleConnCount += 1;
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('event: ready\ndata: {"linuxHost":"h1"}\n\n');
          res.write('event: check-once\ndata: {"provider":"antigravity","linuxHost":"h1","linuxUser":"root"}\n\n');
          if (idleConnCount >= 2) {
            idleAbort.abort();
          }
          req.on('close', () => res.end());
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise<void>((r) => idleServer.listen(0, '127.0.0.1', r));
      const idlePort = (idleServer.address() as AddressInfo).port;
      try {
        await runCheckOnceListener({
          cfg: {
            baseUrl: `http://127.0.0.1:${idlePort}`,
            token: 'test-token',
            hostLabel: 'h1',
            caCertPath: '',
          },
          usersFile: join(tmpHome, 'missing-agy-users.conf'),
          signal: idleAbort.signal,
          baseReconnectMs: 10,
          maxReconnectMs: 20,
          inactivityTimeoutMs: 60,
          triggerFn: (u: string) => idleTriggered.push(u),
        });
        assert.ok(idleConnCount >= 2, `Expected SSE inactivity timeout reconnect, got ${idleConnCount} connections`);
        assert.deepEqual(idleTriggered, []);
      } finally {
        idleAbort.abort();
        idleServer.closeAllConnections?.();
        await new Promise<void>((r) => idleServer.close(() => r()));
      }

      // runRecoverBlocked with recoveryProbe: true sends recoveryProbe on still-locked & non-block error
      const rbStateDir = join(tmpHome, 'rb-probe-state');
      mkdirSync(rbStateDir, { recursive: true });
      writeFileSync(join(rbStateDir, 'live-query.lock'), '', { mode: 0o660 });
      writeFileSync(join(rbStateDir, 'last-live-query'), '', { mode: 0o660 });
      const postedPayloads: any[] = [];
      const rbCodeStillLocked = await runRecoverBlocked({
        provider: 'antigravity',
        linuxUser: 'worker1',
        priorStatus: 'needs_verification',
        recoveryProbe: true,
        cfg: { baseUrl: 'http://127.0.0.1:8795', token: 'tok', hostLabel: 'h1', caCertPath: '' },
        stateDir: rbStateDir,
        withLock: async (_u: string, fn: any) => fn(),
        execAgy: async () => {
          throw new Error('Please verify your account at https://accounts.google.com/verify');
        },
        postFn: async (_url: string, _tok: string, body: any) => {
          postedPayloads.push(body);
          return { ok: true };
        },
      });
      assert.equal(rbCodeStillLocked, 10);
      assert.equal(postedPayloads[0]?.recoveryProbe, true);
      assert.equal(postedPayloads[0]?.status, 'needs_verification');

      const rbCodeErr = await runRecoverBlocked({
        provider: 'antigravity',
        linuxUser: 'worker1',
        priorStatus: 'needs_verification',
        recoveryProbe: true,
        cfg: { baseUrl: 'http://127.0.0.1:8795', token: 'tok', hostLabel: 'h1', caCertPath: '' },
        stateDir: rbStateDir,
        withLock: async (_u: string, fn: any) => fn(),
        execAgy: async () => {
          throw new Error('ETIMEDOUT transient network glitch');
        },
        postFn: async (_url: string, _tok: string, body: any) => {
          postedPayloads.push(body);
          return { ok: true };
        },
      });
      assert.equal(rbCodeErr, 20);
      assert.equal(postedPayloads[1]?.recoveryProbe, true);
      assert.equal(postedPayloads[1]?.status, 'error');

      const rbCodeLockFail = await runRecoverBlocked({
        provider: 'antigravity',
        linuxUser: 'worker1',
        priorStatus: 'needs_verification',
        recoveryProbe: true,
        cfg: { baseUrl: 'http://127.0.0.1:8795', token: 'tok', hostLabel: 'h1', caCertPath: '' },
        stateDir: rbStateDir,
        withLock: async () => {
          const err: any = new Error('live-query.lock busy');
          err.localFailure = true;
          throw err;
        },
        postFn: async (_url: string, _tok: string, body: any) => {
          postedPayloads.push(body);
          return { ok: true };
        },
      });
      assert.equal(rbCodeLockFail, 20);
      assert.equal(postedPayloads[2]?.recoveryProbe, true);
      assert.equal(postedPayloads[2]?.status, 'error');
      assert.deepEqual(postedPayloads[2]?.buckets, []);

      // setup-linux-reporter.sh generates fqd-check-once@.service and fqd-check-once-listener.service
      const setupRoot = join(tmpHome, 'setup-test');
      const etcDir = join(setupRoot, 'etc-fqd');
      const binDir = join(setupRoot, 'bin');
      const systemdDir = join(setupRoot, 'systemd');
      const agyDir = join(setupRoot, 'agy-state');
      execFileSync(
        'bash',
        [
          join(process.cwd(), 'scripts', 'setup-linux-reporter.sh'),
          '--fqd-url',
          'https://fqd.example.test:1455',
          '--token',
          'test-ingest-token',
          '--linux-host',
          'test-host',
          '--users',
          'worker1,worker2',
          '--state-dir',
          agyDir,
        ],
        {
          env: {
            ...process.env,
            FQD_SETUP_TEST_MODE: '1',
            FQD_SETUP_ETC_DIR: etcDir,
            FQD_SETUP_BIN_DIR: binDir,
            FQD_SETUP_SYSTEMD_DIR: systemdDir,
          },
        }
      );
      const tmplUnit = readFileSync(join(systemdDir, 'fqd-check-once@.service'), 'utf8');
      assert.ok(tmplUnit.includes('Type=oneshot'));
      assert.ok(tmplUnit.includes('User=%i'));
      assert.ok(tmplUnit.includes('SuccessExitStatus=0 10 11'));
      assert.ok(tmplUnit.includes('--recover-blocked --provider antigravity --recovery-probe'));

      const listenerUnit = readFileSync(join(systemdDir, 'fqd-check-once-listener.service'), 'utf8');
      assert.ok(listenerUnit.includes('Type=simple'));
      assert.ok(listenerUnit.includes('--listen-check-requests'));
      assert.ok(!existsSync(join(systemdDir, 'fqd-check-once.timer')));
    }

    // 19. Weak-evidence bare 401/403 from agy /usage pushes 'error', while strong evidence pushes lock status
    {
      const agyCredFile = join(tmpHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
      mkdirSync(join(tmpHome, '.gemini', 'antigravity-cli'), { recursive: true });
      writeFileSync(
        agyCredFile,
        JSON.stringify({ token: { access_token: 'tok', refresh_token: 'ref' }, id_token_email: 'worker1@example.com' })
      );
      const stateFile = join(tmpHome, '.cache', 'fqd-state-antigravity.json');
      const pushedQuotas: any[] = [];
      const pushServer = createServer((req, res) => {
        let body = '';
        req.on('data', (c) => {
          body += c;
        });
        req.on('end', () => {
          if (req.url === '/api/local/quota') {
            pushedQuotas.push(JSON.parse(body));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: JSON.parse(body).status }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });
      });
      await new Promise<void>((r) => pushServer.listen(0, '127.0.0.1', () => r()));
      const prevUrl = process.env.FQD_URL;
      const prevTok = process.env.LOCAL_INGEST_TOKEN;
      try {
        const port = (pushServer.address() as AddressInfo).port;
        process.env.FQD_URL = `http://127.0.0.1:${port}`;
        process.env.LOCAL_INGEST_TOKEN = 'test-token';

        const runCase = async (errMsg: string) => {
          rmSync(stateFile, { force: true });
          const before = pushedQuotas.length;
          await runProvider('antigravity', {
            force: true,
            withLock: async (_u: string, fn: any) => fn(),
            execAgy: async () => {
              throw new Error(errMsg);
            },
          });
          assert.equal(pushedQuotas.length, before + 1, `expected quota push for: ${errMsg}`);
          return pushedQuotas[pushedQuotas.length - 1];
        };

        const bare401 = await runCase('HTTP 401 Unauthorized');
        assert.equal(bare401.status, 'error', 'bare 401 should push error');
        assert.equal(bare401.credMtimeMs, undefined);
        const stateAfter401 = JSON.parse(readFileSync(stateFile, 'utf8'));
        assert.equal(stateAfter401.quarantinedIdKey, '', 'bare 401 downgrade must clear quarantinedIdKey');
        assert.equal(stateAfter401.haltedCredMtimeMs, 0, 'bare 401 downgrade must clear haltedCredMtimeMs');
        assert.ok(stateAfter401.backoffUntil > Date.now(), 'bare 401 downgrade must set transient backoffUntil');

        const bareUnauth = await runCase('rpc error: code = Unauthenticated desc = UNAUTHENTICATED');
        assert.equal(bareUnauth.status, 'error', 'bare UNAUTHENTICATED should push error');

        const bare403 = await runCase('HTTP 403 Forbidden');
        assert.equal(bare403.status, 'error', 'bare 403 should push error');
        const stateAfter403 = JSON.parse(readFileSync(stateFile, 'utf8'));
        assert.equal(stateAfter403.quarantinedIdKey, '', 'bare 403 downgrade must clear quarantinedIdKey');
        assert.equal(stateAfter403.haltedCredMtimeMs, 0, 'bare 403 downgrade must clear haltedCredMtimeMs');
        assert.ok(stateAfter403.backoffUntil > Date.now(), 'bare 403 downgrade must set transient backoffUntil');

        // Subsequent healthy run after bare 403 (once transient backoff expires) must not be locally halted
        stateAfter403.backoffUntil = 0;
        writeFileSync(stateFile, JSON.stringify(stateAfter403));
        const beforeRecover = pushedQuotas.length;
        await runProvider('antigravity', {
          force: true,
          withLock: async (_u: string, fn: any) => fn(),
          execAgy: async () => ({ stdout: tsvFull, stderr: '' }),
        });
        assert.equal(pushedQuotas.length, beforeRecover + 1, 'healthy run after bare 403 must not be locally halted');
        assert.equal(pushedQuotas[pushedQuotas.length - 1].status, 'ok');

        // SessionStart recovery probe hitting bare 403 must not persist new halt state
        writeFileSync(
          stateFile,
          JSON.stringify({ lastFqdStatus: 'needs_verification', quarantinedIdKey: '', haltedCredMtimeMs: 0 })
        );
        await runProvider('antigravity', {
          event: 'SessionStart',
          withLock: async (_u: string, fn: any) => fn(),
          execAgy: async () => {
            throw new Error('HTTP 403 Forbidden');
          },
        });
        const stateAfterRecovery403 = JSON.parse(readFileSync(stateFile, 'utf8'));
        assert.equal(stateAfterRecovery403.quarantinedIdKey, '', 'SessionStart bare 403 must not persist quarantinedIdKey');
        assert.equal(stateAfterRecovery403.haltedCredMtimeMs, 0, 'SessionStart bare 403 must not persist haltedCredMtimeMs');
        assert.ok(stateAfterRecovery403.backoffUntil > Date.now(), 'SessionStart bare 403 must set transient backoffUntil');

        const barePermDenied = await runCase('rpc error: code = PermissionDenied desc = PERMISSION_DENIED');
        assert.equal(barePermDenied.status, 'error', 'bare PERMISSION_DENIED should push error');

        const explicitVerify = await runCase('Error: VALIDATION_REQUIRED Please verify your account to continue');
        assert.equal(explicitVerify.status, 'needs_verification', 'explicit verification message should still push needs_verification');

        const explicitReauth = await runCase('401 invalid_grant');
        assert.equal(explicitReauth.status, 'reauth_required', 'explicit invalid_grant should still push reauth_required');

        const explicitTos = await runCase('403 TOS_VIOLATION');
        assert.equal(explicitTos.status, 'quarantined', 'explicit TOS_VIOLATION should still push quarantined');

        const longPrefix = 'x'.repeat(320) + ' ';
        const longTos = await runCase(`${longPrefix}403 TOS_VIOLATION`);
        assert.equal(longTos.status, 'quarantined', 'strong TOS_VIOLATION after >300-char preamble must push quarantined');
        assert.equal(longTos.errorMessage.length, 300, 'errorMessage pushed to FQD must remain 300-char truncated');

        const longReauth = await runCase(`${longPrefix}401 invalid_grant`);
        assert.equal(longReauth.status, 'reauth_required', 'strong invalid_grant after >300-char preamble must push reauth_required');
        assert.equal(longReauth.errorMessage.length, 300, 'errorMessage pushed to FQD must remain 300-char truncated');
      } finally {
        if (prevUrl === undefined) delete process.env.FQD_URL;
        else process.env.FQD_URL = prevUrl;
        if (prevTok === undefined) delete process.env.LOCAL_INGEST_TOKEN;
        else process.env.LOCAL_INGEST_TOKEN = prevTok;
        pushServer.closeAllConnections?.();
        await new Promise<void>((r) => pushServer.close(() => r()));
      }

      // Also verify runRecoverBlocked push site treats bare 401/403 as error, not lock status
      const rbWeakStateDir = join(tmpHome, 'rb-weak-state');
      mkdirSync(rbWeakStateDir, { recursive: true });
      writeFileSync(join(rbWeakStateDir, 'live-query.lock'), '', { mode: 0o660 });
      writeFileSync(join(rbWeakStateDir, 'last-live-query'), '', { mode: 0o660 });
      const rbPayloads: any[] = [];
      for (const [label, errMsg] of [
        ['bare 401', 'HTTP 401 Unauthorized'],
        ['bare 403', 'HTTP 403 Forbidden'],
      ]) {
        const rc = await runRecoverBlocked({
          provider: 'antigravity',
          linuxUser: 'worker1',
          priorStatus: 'reauth_required',
          recoveryProbe: true,
          cfg: { baseUrl: 'http://127.0.0.1:8795', token: 'tok', hostLabel: 'h1', caCertPath: '' },
          stateDir: rbWeakStateDir,
          withLock: async (_u: string, fn: any) => fn(),
          execAgy: async () => {
            throw new Error(errMsg);
          },
          postFn: async (_url: string, _tok: string, body: any) => {
            rbPayloads.push(body);
            return { ok: true };
          },
        });
        assert.equal(rc, 20, `${label} in runRecoverBlocked should return 20`);
        assert.equal(rbPayloads[rbPayloads.length - 1]?.status, 'error', `${label} in runRecoverBlocked should push error`);
      }
      const rcVerify = await runRecoverBlocked({
        provider: 'antigravity',
        linuxUser: 'worker1',
        priorStatus: 'needs_verification',
        recoveryProbe: true,
        cfg: { baseUrl: 'http://127.0.0.1:8795', token: 'tok', hostLabel: 'h1', caCertPath: '' },
        stateDir: rbWeakStateDir,
        withLock: async (_u: string, fn: any) => fn(),
        execAgy: async () => {
          throw new Error('VALIDATION_REQUIRED');
        },
        postFn: async (_url: string, _tok: string, body: any) => {
          rbPayloads.push(body);
          return { ok: true };
        },
      });
      assert.equal(rcVerify, 10);
      assert.equal(rbPayloads[rbPayloads.length - 1]?.status, 'needs_verification');
    }

    console.log('✓ All linux_quota_reporter_tests passed!');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevStateDir === undefined) delete process.env.FQD_AGY_STATE_DIR;
    else process.env.FQD_AGY_STATE_DIR = prevStateDir;
    if (prevSharedDir === undefined) delete process.env.FQD_AGY_SHARED_READINGS_DIR;
    else process.env.FQD_AGY_SHARED_READINGS_DIR = prevSharedDir;
    if (prevUsersFile === undefined) delete process.env.FQD_AGY_USERS_FILE;
    else process.env.FQD_AGY_USERS_FILE = prevUsersFile;
    rmSync(tmpHome, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
