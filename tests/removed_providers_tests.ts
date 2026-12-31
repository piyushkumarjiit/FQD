import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DEFAULT_STATUS_LEVELS } from '../src/constants/statusLevels';
import type { ProviderType } from '../src/models/types';
import { summarizeLiteLlm } from '../src/services/liteLlmUsage';
import { getProvider } from '../src/services/providers';
import { Store } from '../server/src/store';
import { Tracker } from '../server/src/tracker';
import { Logo } from '../web/src/components/common/Logo';
import type { Account } from '../web/src/api';
import { providerColor, providerName, reasonOf, type PanelData } from '../web/src/components/common/bits';

async function testRemovedProvidersGraceful() {
  const removedTypes: ProviderType[] = ['cursor', 'copilot', 'perplexity', 'grok', 'mistral', 'deepseek', 'poe', 'gemini', 'custom'];

  for (const pt of removedTypes) {
    const adapter = getProvider(pt);
    assert.equal(adapter.validateCredentials({ authType: 'cookie', cookies: 'x=y' }), false, `${pt}: validateCredentials returns false`);
    const res = await adapter.fetchUsage(`acc-${pt}`, { authType: 'cookie', cookies: 'x=y' });
    assert.equal(res.snapshot.status, 'not_configured', `${pt}: fetchUsage returns not_configured`);
    assert.match(res.snapshot.errorMessage ?? '', /not supported/i, `${pt}: errorMessage explains direct polling is not supported`);
  }

  // Server Store + Tracker: stored account with removed providerType syncs cleanly without crashing
  const dir = mkdtempSync(join(tmpdir(), 'fqd-removed-prov-'));
  try {
    const store = new Store(dir, 'fqd.db', 'test-secret-0123456789abcdef0123456789');
    const tracker = new Tracker(store);

    for (const pt of ['cursor', 'gemini'] as ProviderType[]) {
      const id = `stored-${pt}`;
      store.upsertAccount({
        id,
        providerType: pt,
        name: `Stored ${pt}`,
        plan: 'Pro',
        orderIndex: 0,
        isActive: true,
        lastStatus: 'ok',
        createdAt: new Date().toISOString(),
        latestSnapshot: {
          accountId: id,
          providerType: pt,
          status: 'ok',
          fetchedAt: new Date().toISOString(),
          planName: 'Pro',
          buckets: [],
        },
      });
      store.setCredentials(id, { authType: 'cookie', cookies: 'stale=1' });

      await tracker.sync(id);
      const updated = store.getAccount(id);
      assert.ok(updated, `sync(${id}) kept account in store`);
      assert.equal(updated.lastStatus, 'not_configured', `${id}: lastStatus becomes not_configured`);
      assert.match(updated.latestSnapshot?.errorMessage ?? '', /not supported/i, `${id}: snapshot carries unsupported message`);

      // UI helpers & Logo render without throwing
      const uiAcc: Account = updated;
      const panelData: PanelData = {
        accounts: [uiAcc],
        overview: null,
        telemetry: null,
        levels: DEFAULT_STATUS_LEVELS,
        gateways: { cliproxyUrl: null, litellmUrl: null },
        intervalMin: 15,
      };
      assert.ok(providerName(pt).length > 0, `${pt}: providerName non-empty`);
      assert.ok(providerColor(pt).length > 0, `${pt}: providerColor non-empty`);
      assert.ok(reasonOf(panelData, uiAcc).length > 0, `${pt}: reasonOf non-empty`);
      const logoHtml = renderToStaticMarkup(React.createElement(Logo, { type: pt, size: 32 }));
      assert.ok(logoHtml.length > 0, `${pt}: Logo renders`);
    }

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function testLiteLlmAndOpenCodeGoModels() {
  const m = (requests: number, spend: number) => ({
    metrics: { api_requests: requests, failed_requests: 0, total_tokens: requests * 100, spend },
  });
  const activity = {
    metadata: { total_api_requests: 9, total_successful_requests: 9, total_failed_requests: 0, total_tokens: 900, total_spend: 1.5 },
    results: [
      {
        breakdown: {
          model_groups: {
            'deepseek-v3': m(4, 0.4),
            'glm-4.7': m(3, 0.6),
            'kimi-k2': m(2, 0.5),
          },
          models: {
            'deepseek/deepseek-chat': m(4, 0.4),
            'zai/glm-4.7': m(3, 0.6),
            'moonshot/kimi-k2': m(2, 0.5),
          },
        },
      },
    ],
  };
  const info = {
    data: [
      { model_name: 'deepseek-v3', litellm_params: { model: 'deepseek/deepseek-chat' }, model_info: { litellm_provider: 'deepseek' } },
      { model_name: 'glm-4.7', litellm_params: { model: 'zai/glm-4.7' }, model_info: { litellm_provider: 'zai' } },
      { model_name: 'kimi-k2', litellm_params: { model: 'moonshot/kimi-k2' }, model_info: { litellm_provider: 'moonshot' } },
    ],
  };

  const summary = summarizeLiteLlm(activity, info, [], new Map(), { days: 1, startDate: '2026-12-30', endDate: '2026-12-31' });
  assert.equal(summary.totals.requests, 9);
  assert.equal(summary.totals.spend, 1.5);
  assert.deepEqual(
    summary.aliases.map((a) => a.alias),
    ['glm-4.7', 'kimi-k2', 'deepseek-v3']
  );
  const byFamily = Object.fromEntries(summary.families.map((f) => [f.family, f]));
  assert.equal(byFamily.DeepSeek?.requests, 4);
  assert.equal(summary.families.reduce((sum, f) => sum + f.requests, 0), 9);
}

async function main() {
  await testRemovedProvidersGraceful();
  testLiteLlmAndOpenCodeGoModels();
  console.log('✓ [PASS] removed_providers_tests: all assertions passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
