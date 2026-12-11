import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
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

    // 10. No googleapis.com fetch + pool state.json / models.json dedupe + agy CLI fixture execution
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: any) => {
      if (String(url).includes('googleapis.com')) {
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
    } finally {
      globalThis.fetch = origFetch;
    }

    // 11. classifyAgyCliError
    assert.equal(classifyAgyCliError('429 rate limit exceeded').status, 'rate_limited');
    assert.equal(classifyAgyCliError('403 Terms of Service').status, 'quarantined');
    assert.equal(classifyAgyCliError('401 invalid_grant').status, 'reauth_required');
    assert.equal(classifyAgyCliError('ETIMEDOUT').status, 'error');

    // 12. Static check: no googleapis.com in antigravity functions
    const reporterSrc = readFileSync(join(process.cwd(), 'scripts', 'linux-quota-reporter.mjs'), 'utf8');
    const agySection = reporterSrc.slice(reporterSrc.indexOf('function parseAgyUsageOutput'), reporterSrc.indexOf('async function extractCloudCode'));
    assert.ok(!agySection.includes('googleapis.com'), 'Antigravity CLI path must not reference googleapis.com');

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
