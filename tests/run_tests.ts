import { parseCurlForProvider, parseManualInput } from '../src/services/curlParser';
import { ClaudeProvider, parseClaudeUsage } from '../src/services/providers/ClaudeProvider';
import { ChatGPTProvider, parseChatGPTUsage } from '../src/services/providers/ChatGPTProvider';
import { mergeWithPrevious } from '../src/services/providers/common';
import { parseAuthCode } from '../src/services/oauth/authCode';
import { identityFromTokens, isChatGPTCallbackUrl } from '../src/services/oauth/chatgptOAuth';
import { claudePlanFromProfile, isClaudeCallbackUrl } from '../src/services/oauth/claudeOAuth';
import { AccountCredentials, UsageSnapshot } from '../src/models/types';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, extraInfo?: string) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✓ [PASS] ${testName}`);
  } else {
    failedTests++;
    console.error(`  ✗ [FAIL] ${testName} ${extraInfo ? `-> ${extraInfo}` : ''}`);
    console.log(`::error file=tests/run_tests.ts::[FAIL] ${testName} ${extraInfo ? `-> ${extraInfo.replace(/\r?\n/g, ' ')}` : ''}`);
  }
}

declare const Buffer: any;

function fakeJwt(payload: Record<string, any>): string {
  const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none' })}.${b64(payload)}.sig`;
}

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
  credentials?: string;
  body?: string;
}

/** Replaces global fetch with a router; returns the recorded calls. */
function mockFetch(handler: (url: string, init: any) => { status: number; body: any }): RecordedCall[] {
  const calls: RecordedCall[] = [];
  (globalThis as any).fetch = async (url: string, init: any = {}) => {
    calls.push({ url, headers: init.headers || {}, credentials: init.credentials, body: init.body });
    const { status, body } = handler(url, init);
    const text = typeof body === 'string' ? body : JSON.stringify(body);
    return {
      ok: status >= 200 && status < 300,
      status,
      redirected: false,
      text: async () => text,
      json: async () => JSON.parse(text),
    } as any;
  };
  return calls;
}

async function runAllTests() {
  const realFetch = globalThis.fetch;
  console.log('\n========================================');
  console.log('  FQD - UNIT & E2E TESTS  ');
  console.log('========================================\n');

  console.log('Suite 1: cURL and manual input');
  {
    const claudeCurl = `curl 'https://claude.ai/api/organizations/org-uuid-12345/usage' -H 'cookie: sessionKey=sk-ant-sid01-testkey123; other=val' -H 'origin: https://claude.ai'`;
    const claudeParsed = parseCurlForProvider(claudeCurl, 'claude');
    assert(claudeParsed.orgId === 'org-uuid-12345', 'Claude cURL: orgId');
    assert(claudeParsed.sessionKey === 'sk-ant-sid01-testkey123', 'Claude cURL: sessionKey');

    const cmdCurl = `curl ^"https://claude.ai/api/organizations/org-9/usage^" ^\n  -H ^"cookie: sessionKey=sk-ant-sid01-cmd; a=b^"`;
    assert(parseCurlForProvider(cmdCurl, 'claude').sessionKey === 'sk-ant-sid01-cmd', 'Claude cURL (cmd/Windows format)');

    const chatgptCurl = `curl 'https://chatgpt.com/backend-api/wham/usage' -H 'cookie: __Secure-next-auth.session-token=jwt; cf_clearance=abc' -H 'chatgpt-account-id: acct-openai-99'`;
    assert(parseCurlForProvider(chatgptCurl, 'chatgpt').orgId === 'acct-openai-99', 'ChatGPT cURL: account id');

    const m1 = parseManualInput('sk-ant-sid01-abc_DEF-123', 'claude');
    assert(m1.ok && m1.credentials.sessionKey === 'sk-ant-sid01-abc_DEF-123' && m1.credentials.authType === 'cookie', 'Manual input: bare sessionKey');
    const m2 = parseManualInput('Bearer ' + fakeJwt({ a: 1 }), 'chatgpt');
    assert(m2.ok && m2.credentials.authType === 'token', 'Manual input: ChatGPT access token');
    assert(!parseManualInput('hello', 'claude').ok, 'Manual input: garbage is rejected');
  }

  console.log('\nSuite 2: OAuth callback and codes');
  {
    assert(isClaudeCallbackUrl('https://console.anthropic.com/oauth/code/callback?code=abc&state=xyz'), 'Claude callback recognized');
    assert(!isClaudeCallbackUrl('https://claude.ai/oauth/authorize?code=true'), 'Claude authorize ≠ callback');
    assert(isChatGPTCallbackUrl('http://localhost:1455/auth/callback?code=c1&state=s1'), 'ChatGPT callback recognized');
    const c1 = parseAuthCode('http://localhost:1455/auth/callback?code=c%2B1&state=s1');
    assert(c1?.code === 'c+1' && c1?.state === 's1', 'parseAuthCode: from URL');
    const c2 = parseAuthCode('abc123#st456');
    assert(c2?.code === 'abc123' && c2?.state === 'st456', 'parseAuthCode: code#state format');
    assert(parseAuthCode('   ') === null, 'parseAuthCode: empty string');

    const id = identityFromTokens(
      fakeJwt({ email: 'two@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'acc-2', chatgpt_plan_type: 'plus' } })
    );
    assert(id.email === 'two@example.com' && id.accountId === 'acc-2' && id.plan === 'Plus', 'ChatGPT: email/account/plan from id_token');

    assert(claudePlanFromProfile({ organization: { rate_limit_tier: 'default_claude_max_20x' } }) === 'Max 20x', 'Claude plan: Max 20x');
    assert(claudePlanFromProfile({ organization: { organization_type: 'claude_pro' } }) === 'Pro', 'Claude plan: Pro');
  }

  console.log('\nSuite 3: API response parsing');
  {
    const buckets = parseClaudeUsage({
      five_hour: { utilization: 32, resets_at: new Date(Date.now() + 3600e3).toISOString() },
      seven_day: { utilization: 48.4, resets_at: null },
      seven_day_opus: null,
      extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1250, utilization: 25 },
    });
    assert(buckets.length === 3, 'Claude: 5h + weekly + extra usage');
    assert(buckets[0].remainingPercent === 68, 'Claude: 5h remaining = 68%');
    assert(buckets[2].details?.used === '12.50', 'Claude: extra usage in $');

    const gpt = parseChatGPTUsage({
      plan_type: 'pro',
      rate_limit: {
        primary_window: { used_percent: 48, limit_window_seconds: 18000, reset_after_seconds: 600 },
        secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: Math.floor(Date.now() / 1000) + 9999 },
      },
      credits: { balance: '12.5', unlimited: false },
    });
    assert(gpt.buckets.length === 2 && gpt.buckets[0].label === 'Codex · 5h', 'ChatGPT: 5h and weekly windows');
    assert(gpt.buckets[1].windowType === 'weekly_7d', 'ChatGPT: weekly window');
    assert(gpt.plan === 'Pro' && gpt.credits === 12.5, 'ChatGPT: plan and credits');
  }

  console.log('\nSuite 4: Isolation of multiple accounts of the same provider');
  {
    const usageByToken: Record<string, number> = { 'tok-A': 20, 'tok-B': 90 };
    const calls = mockFetch((url, init) => {
      const token = (init.headers.Authorization || '').replace('Bearer ', '');
      if (url.includes('/api/oauth/usage')) return { status: 200, body: { five_hour: { utilization: usageByToken[token], resets_at: null } } };
      if (url.includes('/api/oauth/profile'))
        return { status: 200, body: { account: { email: token === 'tok-A' ? 'a@x.com' : 'b@x.com' }, organization: { organization_type: 'claude_pro' } } };
      return { status: 404, body: {} };
    });

    const provider = new ClaudeProvider();
    const far = Date.now() + 3600e3;
    const [ra, rb] = await Promise.all([
      provider.fetchUsage('claude-a', { authType: 'oauth', accessToken: 'tok-A', refreshToken: 'r-A', expiresAt: far }),
      provider.fetchUsage('claude-b', { authType: 'oauth', accessToken: 'tok-B', refreshToken: 'r-B', expiresAt: far }),
    ]);
    assert(ra.snapshot.buckets[0].utilizationPercent === 20 && rb.snapshot.buckets[0].utilizationPercent === 90, 'Two Claude accounts get THEIR OWN limits');
    assert(ra.snapshot.email === 'a@x.com' && rb.snapshot.email === 'b@x.com', 'Each account is identified by its own email');
    assert(calls.every((c) => c.credentials === 'omit'), 'All requests without a shared cookie-jar (credentials: omit)');
    assert(!calls.some((c) => 'Cookie' in c.headers), 'OAuth requests carry no cookie');

    // ChatGPT: two accounts, each with its own ChatGPT-Account-Id
    const gptCalls = mockFetch((url, init) => {
      if (url.includes('wham/usage'))
        return { status: 200, body: { plan_type: 'plus', rate_limit: { primary_window: { used_percent: init.headers['ChatGPT-Account-Id'] === 'acc-1' ? 5 : 70 } } } };
      return { status: 404, body: {} };
    });
    const gp = new ChatGPTProvider();
    const tokenFor = (acc: string) =>
      fakeJwt({ exp: Math.floor(far / 1000), 'https://api.openai.com/auth': { chatgpt_account_id: acc } });
    const g1 = await gp.fetchUsage('gpt-1', { authType: 'oauth', accessToken: tokenFor('acc-1'), expiresAt: far });
    const g2 = await gp.fetchUsage('gpt-2', { authType: 'oauth', accessToken: tokenFor('acc-2'), expiresAt: far });
    assert(g1.snapshot.buckets[0].utilizationPercent === 5 && g2.snapshot.buckets[0].utilizationPercent === 70, 'Two ChatGPT accounts get THEIR OWN limits');
    assert(gptCalls.map((c) => c.headers['ChatGPT-Account-Id']).join(',') === 'acc-1,acc-2', 'ChatGPT-Account-Id is taken from the account token');
  }

  console.log('\nSuite 5: Token refresh');
  {
    const calls = mockFetch((url, init) => {
      if (url.includes('/v1/oauth/token')) {
        const body = JSON.parse(init.body);
        return { status: 200, body: { access_token: 'new-' + body.refresh_token, refresh_token: 'rotated', expires_in: 28800 } };
      }
      if (url.includes('/api/oauth/usage')) {
        const ok = init.headers.Authorization === 'Bearer new-r-old';
        return ok ? { status: 200, body: { five_hour: { utilization: 1, resets_at: null } } } : { status: 401, body: {} };
      }
      if (url.includes('/api/oauth/profile')) return { status: 200, body: { account: { email: 'a@x.com' }, organization: {} } };
      return { status: 404, body: {} };
    });
    const expired: AccountCredentials = { authType: 'oauth', accessToken: 'old', refreshToken: 'r-old', expiresAt: Date.now() - 1000 };
    const res = await new ClaudeProvider().fetchUsage('claude-a', expired);
    assert(res.snapshot.status === 'ok', 'Expired access token is refreshed automatically');
    assert(res.updatedCredentials?.refreshToken === 'rotated', 'New refresh token is saved (rotation)');
    assert(calls[0].url.includes('/v1/oauth/token'), 'Refresh happens before the limits request');

    mockFetch(() => ({ status: 400, body: { error: 'invalid_grant' } }));
    const dead = await new ClaudeProvider().fetchUsage('claude-a', expired);
    assert(dead.snapshot.status === 'reauth_required', 'Revoked refresh token → Sign-in required');
  }

  console.log('\nSuite 6: Honest statuses and stale data');
  {
    (globalThis as any).fetch = realFetch;
    const legacy = await new ClaudeProvider().fetchUsage('c', { webSessionActive: true });
    assert(legacy.snapshot.status === 'reauth_required' && legacy.snapshot.buckets.length === 0, 'Legacy web session without key: no fake 0%');

    const empty = await new ChatGPTProvider().fetchUsage('g', {});
    assert(empty.snapshot.status === 'not_configured', 'ChatGPT without data → not_configured');

    const prev: UsageSnapshot = {
      accountId: 'x', providerType: 'claude', planName: 'Pro', status: 'ok', fetchedAt: '2026-01-01T00:00:00Z',
      buckets: parseClaudeUsage({ five_hour: { utilization: 40, resets_at: null } }),
    };
    const failed: UsageSnapshot = { ...prev, status: 'rate_limited', errorMessage: '429', buckets: [], fetchedAt: new Date().toISOString() };
    const merged = mergeWithPrevious(failed, prev);
    assert(merged.isStale === true && merged.buckets[0].utilizationPercent === 40 && merged.status === 'rate_limited', 'Transient failure: last real data is marked stale');
  }

  console.log('\n========================================');
  console.log(`SUMMARY: Total: ${totalTests} | Passed: ${passedTests} | Failed: ${failedTests}`);
  console.log('========================================\n');

  if (failedTests > 0) process.exit(1);
}

runAllTests().catch((e) => {
  console.error('Fatal test error:', e);
  process.exit(1);
});
