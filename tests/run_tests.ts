import * as assert from 'node:assert/strict';
import type { AccountCredentials, UsageSnapshot } from '../src/models/types';
import * as curlParser from '../src/services/curlParser';
import * as authCode from '../src/services/oauth/authCode';
import * as chatgptOAuth from '../src/services/oauth/chatgptOAuth';
import * as claudeOAuth from '../src/services/oauth/claudeOAuth';
import * as chatgptProvider from '../src/services/providers/ChatGPTProvider';
import * as claudeProvider from '../src/services/providers/ClaudeProvider';
import * as providerCommon from '../src/services/providers/common';
type FetchCall = { url: string; headers: Record<string, string>; body?: string; credentials?: string };
type TestStats = { total: number; passed: number; failed: number };
const stats: TestStats = { total: 0, passed: 0, failed: 0 };
const verify = (label: string, fn: () => void): void => {
  stats.total += 1;
  try {
    fn();
    stats.passed += 1;
    console.log(`  PASS: ${label}`);
  } catch (err: any) { stats.failed += 1; console.error(`  FAIL: ${label} -> ${err?.message ?? String(err)}`); } };
const buildUnsignedJwt = (claims: Record<string, any>): string => {
  const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode(claims)}.sig`;
};
const stubFetch = (
  responder: (url: string, init: Record<string, any>) => { status: number; body: unknown },
): FetchCall[] => {
  const log: FetchCall[] = [];
  (globalThis as any).fetch = async (url: string, init: Record<string, any> = {}) => {
    log.push({ url, headers: init.headers ?? {}, credentials: init.credentials, body: init.body });
    const reply = responder(url, init);
    const raw = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
    return Object.assign({ ok: reply.status >= 200 && reply.status < 300, status: reply.status, redirected: false }, { text: async () => raw, json: async () => JSON.parse(raw) }); };
  return log;
};
const testCurlAndManualInputs = (): void => {
  console.log('\n[1] cURL and manual credential parsing');
  const claudeCmd =
    "curl 'https://claude.ai/api/organizations/org-uuid-12345/usage' " +
    "-H 'cookie: sessionKey=sk-ant-sid01-testkey123; other=val' -H 'origin: https://claude.ai'";
  const claudeOut = curlParser.parseCurlForProvider(claudeCmd, 'claude');
  verify('Claude cURL extracts orgId', () => assert.equal(claudeOut.orgId, 'org-uuid-12345'));
  verify('Claude cURL extracts sessionKey', () =>
    assert.equal(claudeOut.sessionKey, 'sk-ant-sid01-testkey123'),
  );
  const winCmd =
    'curl ^"https://claude.ai/api/organizations/org-9/usage^" ^\n' +
    '  -H ^"cookie: sessionKey=sk-ant-sid01-cmd; a=b^"';
  verify('Claude Windows cmd cURL extracts sessionKey', () =>
    assert.equal(curlParser.parseCurlForProvider(winCmd, 'claude').sessionKey, 'sk-ant-sid01-cmd'),
  );
  const gptCmd =
    "curl 'https://chatgpt.com/backend-api/wham/usage' " +
    "-H 'cookie: __Secure-next-auth.session-token=jwt; cf_clearance=abc' " +
    "-H 'chatgpt-account-id: acct-openai-99'";
  verify('ChatGPT cURL extracts account id', () =>
    assert.equal(curlParser.parseCurlForProvider(gptCmd, 'chatgpt').orgId, 'acct-openai-99'),
  );
  const bareKey = curlParser.parseManualInput('sk-ant-sid01-abc_DEF-123', 'claude');
  verify('Manual bare sessionKey accepted for Claude', () => {
    assert.equal(bareKey.ok, true);
    if (bareKey.ok) {
      assert.equal(bareKey.credentials.sessionKey, 'sk-ant-sid01-abc_DEF-123');
      assert.equal(bareKey.credentials.authType, 'cookie');
    }
  });
  const bearerToken = curlParser.parseManualInput(`Bearer ${buildUnsignedJwt({ a: 1 })}`, 'chatgpt');
  verify('Manual Bearer JWT accepted for ChatGPT', () => {
    assert.equal(bearerToken.ok, true);
    if (bearerToken.ok) assert.equal(bearerToken.credentials.authType, 'token');
  });
  verify('Manual invalid input rejected for Claude', () =>
    assert.equal(curlParser.parseManualInput('hello', 'claude').ok, false),
  );
};
const testOAuthCallbacksAndIdentity = (): void => {
  console.log('\n[2] OAuth callbacks, codes, and identity');
  verify('Claude callback URL recognized', () =>
    assert.equal(
      claudeOAuth.isClaudeCallbackUrl('https://console.anthropic.com/oauth/code/callback?code=abc&state=xyz'),
      true,
    ),
  );
  verify('Claude authorize URL not treated as callback', () =>
    assert.equal(claudeOAuth.isClaudeCallbackUrl('https://claude.ai/oauth/authorize?code=true'), false),
  );
  verify('ChatGPT callback URL recognized', () =>
    assert.equal(chatgptOAuth.isChatGPTCallbackUrl('http://localhost:1455/auth/callback?code=c1&state=s1'), true),
  );
  const fromUrl = authCode.parseAuthCode('http://localhost:1455/auth/callback?code=c%2B1&state=s1');
  verify('parseAuthCode decodes callback URL', () => {
    assert.equal(fromUrl?.code, 'c+1');
    assert.equal(fromUrl?.state, 's1');
  });
  const fromHash = authCode.parseAuthCode('abc123#st456');
  verify('parseAuthCode splits code#state', () => {
    assert.equal(fromHash?.code, 'abc123');
    assert.equal(fromHash?.state, 'st456');
  });
  verify('parseAuthCode rejects whitespace-only input', () => assert.equal(authCode.parseAuthCode('   '), null));
  const identity = chatgptOAuth.identityFromTokens(
    buildUnsignedJwt({
      email: 'two@example.com',
      'https://api.openai.com/auth': { chatgpt_account_id: 'acc-2', chatgpt_plan_type: 'plus' },
    }),
  );
  verify('ChatGPT identityFromTokens extracts email, accountId, plan', () => {
    assert.equal(identity.email, 'two@example.com');
    assert.equal(identity.accountId, 'acc-2');
    assert.equal(identity.plan, 'Plus');
  });
  verify('Claude plan Max 20x detected', () =>
    assert.equal(
      claudeOAuth.claudePlanFromProfile({ organization: { rate_limit_tier: 'default_claude_max_20x' } }),
      'Max 20x',
    ),
  );
  verify('Claude plan Pro detected', () =>
    assert.equal(claudeOAuth.claudePlanFromProfile({ organization: { organization_type: 'claude_pro' } }), 'Pro'),
  );
};
const testUsagePayloadParsing = (): void => {
  console.log('\n[3] Usage API payload parsing');
  const claudeBuckets = claudeProvider.parseClaudeUsage({
    five_hour: { utilization: 32, resets_at: new Date(Date.now() + 3600e3).toISOString() },
    seven_day: { utilization: 48.4, resets_at: null },
    seven_day_opus: null,
    extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25 },
  });
  verify('Claude payload yields 3 buckets', () => assert.equal(claudeBuckets.length, 3));
  verify('Claude 5h remainingPercent is 68', () => assert.equal(claudeBuckets[0].remainingPercent, 68));
  verify('Claude extra_usage formats USD cents', () => assert.equal(claudeBuckets[2].details?.used, '12.50'));
  const gpt = chatgptProvider.parseChatGPTUsage({
    plan_type: 'pro',
    rate_limit: {
      primary_window: { used_percent: 48, limit_window_seconds: 18000, reset_after_seconds: 600 },
      secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 9999 }, },
    credits: { balance: '12.5', unlimited: false },
  });
  verify('ChatGPT payload yields 5h and weekly windows', () => {
    assert.equal(gpt.buckets.length, 2);
    assert.equal(gpt.buckets[0].label, 'Codex · 5h');
    assert.equal(gpt.buckets[1].windowType, 'weekly_7d');
  });
  verify('ChatGPT payload extracts plan and numeric credits', () => {
    assert.equal(gpt.plan, 'Pro');
    assert.equal(gpt.credits, 12.5);
  });
};
async function testMultiAccountIsolation(): Promise<void> {
  console.log('\n[4] Multi-account isolation');
  const utilMap: Record<string, number> = { 'tok-A': 20, 'tok-B': 90 };
  const claudeCalls = stubFetch((url, init) => {
    const token = String(init.headers?.Authorization ?? '').replace('Bearer ', '');
    if (url.includes('/api/oauth/usage')) {
      return { status: 200, body: { five_hour: { utilization: utilMap[token], resets_at: null } } };
    }
    if (url.includes('/api/oauth/profile')) {
      return {
        status: 200,
        body: {
          account: { email: token === 'tok-A' ? 'a@x.com' : 'b@x.com' },
          organization: { organization_type: 'claude_pro' },
        },
      };
    }
    return { status: 404, body: {} };
  });
  const claude = new claudeProvider.ClaudeProvider();
  const futureExpiry = Date.now() + 3600e3;
  const [resA, resB] = await Promise.all([
    claude.fetchUsage('claude-a', { authType: 'oauth', accessToken: 'tok-A', refreshToken: 'r-A', expiresAt: futureExpiry }),
    claude.fetchUsage('claude-b', { authType: 'oauth', accessToken: 'tok-B', refreshToken: 'r-B', expiresAt: futureExpiry }),
  ]);
  verify('Claude accounts retain distinct utilization', () => {
    assert.equal(resA.snapshot.buckets[0].utilizationPercent, 20);
    assert.equal(resB.snapshot.buckets[0].utilizationPercent, 90);
  });
  verify('Claude accounts retain distinct emails', () => {
    assert.equal(resA.snapshot.email, 'a@x.com');
    assert.equal(resB.snapshot.email, 'b@x.com');
  });
  verify('All requests use credentials: omit', () => assert.equal(claudeCalls.every((c) => c.credentials === 'omit'), true));
  verify('OAuth requests send no Cookie header', () =>
    assert.equal(claudeCalls.some((c) => 'Cookie' in c.headers), false),
  );
  const gptCalls = stubFetch((url, init) => {
    if (url.includes('wham/usage')) {
      const pct = init.headers?.['ChatGPT-Account-Id'] === 'acc-1' ? 5 : 70;
      return { status: 200, body: { plan_type: 'plus', rate_limit: { primary_window: { used_percent: pct } } } };
    }
    return { status: 404, body: {} };
  });
  const gpt = new chatgptProvider.ChatGPTProvider();
  const makeToken = (acctId: string) =>
    buildUnsignedJwt({ exp: Math.floor(futureExpiry / 1000), 'https://api.openai.com/auth': { chatgpt_account_id: acctId } });
  const g1 = await gpt.fetchUsage('gpt-1', { authType: 'oauth', accessToken: makeToken('acc-1'), expiresAt: futureExpiry });
  const g2 = await gpt.fetchUsage('gpt-2', { authType: 'oauth', accessToken: makeToken('acc-2'), expiresAt: futureExpiry });
  verify('ChatGPT accounts retain distinct utilization', () => {
    assert.equal(g1.snapshot.buckets[0].utilizationPercent, 5);
    assert.equal(g2.snapshot.buckets[0].utilizationPercent, 70);
  });
  verify('ChatGPT-Account-Id matches each account token', () => assert.equal(gptCalls.map((c) => c.headers['ChatGPT-Account-Id']).join(','), 'acc-1,acc-2')); };
async function testTokenRefreshFlow(): Promise<void> {
  console.log('\n[5] OAuth token refresh and rotation');
  const calls = stubFetch((url, init) => {
    if (url.includes('/v1/oauth/token')) {
      const payload = JSON.parse(init.body);
      return {
        status: 200,
        body: { access_token: `new-${payload.refresh_token}`, refresh_token: 'rotated', expires_in: 28800 },
      };
    }
    if (url.includes('/api/oauth/usage')) {
      return init.headers?.Authorization === 'Bearer new-r-old'
        ? { status: 200, body: { five_hour: { utilization: 1, resets_at: null } } }
        : { status: 401, body: {} };
    }
    if (url.includes('/api/oauth/profile')) { return { status: 200, body: { account: { email: 'a@x.com' }, organization: {} } }; }
    return { status: 404, body: {} }; });
  const expired: AccountCredentials = { authType: 'oauth', accessToken: 'old', refreshToken: 'r-old', expiresAt: Date.now() - 1000 };
  const refreshed = await new claudeProvider.ClaudeProvider().fetchUsage('claude-a', expired);
  verify('Expired token refreshes automatically', () => assert.equal(refreshed.snapshot.status, 'ok'));
  verify('Rotated refresh token is returned', () =>
    assert.equal(refreshed.updatedCredentials?.refreshToken, 'rotated'),
  );
  verify('Token endpoint called before usage endpoint', () =>
    assert.equal(calls[0].url.includes('/v1/oauth/token'), true),
  );
  stubFetch(() => ({ status: 400, body: { error: 'invalid_grant' } }));
  const revoked = await new claudeProvider.ClaudeProvider().fetchUsage('claude-a', expired);
  verify('Revoked refresh token surfaces reauth_required', () => assert.equal(revoked.snapshot.status, 'reauth_required')); };
async function testHonestStatusesAndStaleMerge(realFetch: typeof globalThis.fetch): Promise<void> {
  console.log('\n[6] Honest failure statuses and stale preservation');
  (globalThis as any).fetch = realFetch;
  const legacy = await new claudeProvider.ClaudeProvider().fetchUsage('c', { webSessionActive: true });
  verify('Legacy web session without key returns reauth_required with empty buckets', () => {
    assert.equal(legacy.snapshot.status, 'reauth_required');
    assert.equal(legacy.snapshot.buckets.length, 0);
  });
  const unconfigured = await new chatgptProvider.ChatGPTProvider().fetchUsage('g', {});
  verify('Empty ChatGPT credentials return not_configured', () =>
    assert.equal(unconfigured.snapshot.status, 'not_configured'),
  );
  const previous: UsageSnapshot = {
    accountId: 'x',
    providerType: 'claude',
    planName: 'Pro',
    status: 'ok',
    fetchedAt: '2026-01-01T00:00:00Z',
    buckets: claudeProvider.parseClaudeUsage({ five_hour: { utilization: 40, resets_at: null } }) };
  const transient: UsageSnapshot = { ...previous, status: 'rate_limited', errorMessage: '429', buckets: [], fetchedAt: new Date().toISOString() };
  const merged = providerCommon.mergeWithPrevious(transient, previous);
  verify('Transient failure preserves prior buckets marked stale', () => { assert.equal(merged.isStale, true); assert.equal(merged.buckets[0].utilizationPercent, 40); assert.equal(merged.status, 'rate_limited'); }); };
const main = async (): Promise<void> => {
  const realFetchFn = globalThis.fetch;
  try {
    testCurlAndManualInputs();
    testOAuthCallbacksAndIdentity();
    testUsagePayloadParsing();
    await testMultiAccountIsolation();
    await testTokenRefreshFlow();
    await testHonestStatusesAndStaleMerge(realFetchFn);
  } finally { (globalThis as any).fetch = realFetchFn; }
  console.log(`\nSummary: ${stats.passed}/${stats.total} passed, ${stats.failed} failed`);
  if (stats.failed > 0) process.exit(1);
};
main().catch((err) => { console.error('Unhandled test runner error:', err); process.exit(1); });
