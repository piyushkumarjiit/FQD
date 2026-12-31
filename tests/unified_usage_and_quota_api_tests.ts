import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, type ServerAccount } from '../server/src/store';
import { parseOpenRouterModels, computeEstimatedCostUsd } from '../server/src/modelPricing';
import { buildQuotaView, filterQuotaView, matchModelWindows, recommendQuotaAccount } from '../server/src/quotaCache';
import { makeBucket } from '../src/services/providers/common';

function runTests() {
  // 1. OpenRouter pricing parser & null for unpriced models
  const parsed = parseOpenRouterModels({
    data: [
      {
        id: 'google/gemini-2.5-pro',
        pricing: { prompt: '0.00000125', completion: '0.00001', input_cache_read: '0.00000031' },
      },
      {
        id: 'anthropic/claude-sonnet-4',
        pricing: { prompt: '0.000003', completion: '0.000015', input_cache_read: '0.0000003' },
      },
    ],
  }, 1000);
  const rateMap = new Map(
    parsed.map((r) => [r.modelKey, { input: r.inputCost, output: r.outputCost, cacheRead: r.cacheReadCost, source: r.source }])
  );
  const priced = computeEstimatedCostUsd(
    { model: 'gemini-2.5-pro-high', inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0 },
    rateMap
  );
  assert.ok(priced !== null && Math.abs(priced - 2.25) < 0.001, `Expected ~$2.25, got ${priced}`);

  const unpriced = computeEstimatedCostUsd(
    { model: 'gemini-2.5-flash-lite', inputTokens: 500_000, outputTokens: 50_000, cacheReadTokens: 0 },
    rateMap
  );
  assert.equal(unpriced, null, 'Unpriced model should return null instead of 0');

  // 2. Store: retention, window history archiving, and accountUsageTotals
  const dir = mkdtempSync(join(tmpdir(), 'fqd-unified-'));
  const store = new Store(dir, 'test.db', 'test-secret-1234567890');
  try {
    assert.equal(store.getUsageWindowRetentionDays(), 180);
    assert.equal(store.setUsageWindowRetentionDays(365), 365);
    assert.equal(store.getUsageWindowRetentionDays(), 365);
    assert.equal(store.setUsageWindowRetentionDays(2), 7);

    const now = Date.now();
    const prevReset = now - 60_000;
    const nextReset = now + 5 * 3600_000;

    const acc: ServerAccount = {
      id: 'local:203.0.113.10:worker-a:antigravity',
      name: 'worker-a@203.0.113.10',
      providerType: 'antigravity',
      plan: 'pro',
      email: 'worker-a@example.com',
      orderIndex: 0,
      isActive: true,
      readOnly: true,
      linuxUser: 'worker-a',
      linuxHost: '203.0.113.10',
      lastStatus: 'ok',
      createdAt: new Date(now - 86_400_000).toISOString(),
      latestSnapshot: {
        accountId: 'local:203.0.113.10:worker-a:antigravity',
        providerType: 'antigravity',
        planName: 'pro',
        status: 'ok',
        fetchedAt: new Date(prevReset - 120_000).toISOString(),
        buckets: [makeBucket('gemini_5h', 'Gemini 5h', 'session_5h', 80, new Date(prevReset).toISOString())],
      },
    };
    store.upsertAccount(acc);

    store.recordLocalUsage([
      {
        requestId: 'req-1',
        ts: prevReset - 300_000,
        accountId: acc.id,
        linuxUser: 'worker-a',
        linuxHost: '203.0.113.10',
        provider: 'antigravity',
        model: 'gemini-2.5-pro',
        inputTokens: 100_000,
        outputTokens: 20_000,
        cacheReadTokens: 0,
        totalTokens: 120_000,
      },
    ]);

    // Roll reset forward -> should archive the previous 5h window
    acc.latestSnapshot = {
      accountId: acc.id,
      providerType: 'antigravity',
      planName: 'pro',
      status: 'ok',
      fetchedAt: new Date(now).toISOString(),
      buckets: [makeBucket('gemini_5h', 'Gemini 5h', 'session_5h', 10, new Date(nextReset).toISOString())],
    };
    store.upsertAccount(acc);

    const hist = store.listWindowHistory(acc.id);
    assert.ok(hist.some((h) => h.windowType === '5h' && h.totalTokens === 120_000 && h.requests === 1), 'Expected archived 5h window');

    const tot7d = store.accountUsageTotals(acc, now - 7 * 86_400_000, now);
    assert.equal(tot7d.requests, 1);
    assert.equal(tot7d.totalTokens, 120_000);

    // 3. Agent Quota API: account + model, email + model, recommendQuotaAccount
    const acc2: ServerAccount = {
      ...acc,
      id: 'local:203.0.113.10:worker-b:antigravity',
      name: 'worker-b@203.0.113.10',
      email: 'worker-b@example.com',
      linuxUser: 'worker-b',
      latestSnapshot: {
        accountId: 'local:203.0.113.10:worker-b:antigravity',
        providerType: 'antigravity',
        planName: 'pro',
        status: 'ok',
        fetchedAt: new Date(now).toISOString(),
        buckets: [
          makeBucket('gemini_5h', 'Gemini 5h', 'session_5h', 5, new Date(nextReset).toISOString()),
          makeBucket('3p_5h', '3P 5h', 'session_5h', 90, new Date(nextReset).toISOString()),
        ],
      },
    };
    store.upsertAccount(acc2);

    const view = buildQuotaView([acc, acc2], undefined, now);
    const byEmailModel = filterQuotaView(view, { email: 'worker-b@example.com', model: 'gemini-2.5-pro' }, now);
    assert.equal(byEmailModel.accounts.length, 1);
    assert.equal(byEmailModel.accounts[0].modelRemainingPct, 95);
    assert.equal(byEmailModel.accounts[0].modelWindows?.[0].id, 'gemini_5h');

    const byAcc3p = filterQuotaView(view, { account: 'worker-b@203.0.113.10', model: 'claude-sonnet-4' }, now);
    assert.equal(byAcc3p.accounts.length, 1);
    assert.equal(byAcc3p.accounts[0].modelRemainingPct, 10);

    const recGemini = recommendQuotaAccount(view, { model: 'gemini-2.5-pro', minRemainingPct: 92, source: 'local_linux' }, now);
    assert.equal(recGemini.recommended?.id, acc2.id);

    const recClaude = recommendQuotaAccount(view, { model: 'claude-sonnet-4', minRemainingPct: 50, source: 'local_linux' }, now);
    assert.equal(recClaude.recommended, null);

    // 4. Historical Codex/Gemini uncached input normalization & dailySeries
    const codexAcc: ServerAccount = {
      ...acc,
      id: 'local:203.0.113.10:worker-c:chatgpt',
      name: 'worker-c@203.0.113.10 (codex)',
      providerType: 'chatgpt',
      linuxUser: 'worker-c',
      linuxHost: '203.0.113.10',
    };
    store.upsertAccount(codexAcc);
    store.recordLocalUsage([
      {
        requestId: 'codex-hist-1',
        ts: now - 3600_000,
        accountId: codexAcc.id,
        linuxUser: 'worker-c',
        linuxHost: '203.0.113.10',
        provider: 'chatgpt',
        model: 'gpt-5-codex',
        inputTokens: 1000, // historical OpenAI/Codex raw input includes 800 cacheRead
        outputTokens: 200,
        cacheReadTokens: 800,
        totalTokens: 1200,
        estimatedCostUsd: 0.01,
      },
    ]);
    const codexTotals = store.accountUsageTotals(codexAcc, now - 86_400_000, now + 1000);
    assert.equal(codexTotals.inputTokens, 200, 'Historical Codex inputTokens normalized to uncached (1000 - 800)');
    assert.equal(codexTotals.cacheReadTokens, 800);
    assert.equal(codexTotals.outputTokens, 200);
    assert.equal(
      codexTotals.inputTokens + codexTotals.cacheReadTokens + codexTotals.outputTokens,
      codexTotals.totalTokens,
      'Normalized In + Cache + Out equals totalTokens'
    );
    const daily = store.localUsageDailySeries(now - 7 * 86_400_000, now + 1000);
    assert.equal(daily.reduce((s, d) => s + d.totalTokens, 0) >= 1200, true, 'localUsageDailySeries includes Codex turn');

    console.log('✓ All unified usage & agent quota API tests passed!');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

runTests();
