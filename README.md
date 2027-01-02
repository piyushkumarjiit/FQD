<div align='center'>
<img src="web/public/icon.svg" width="88" height="88" alt="FQD logo" />

# FQD — Fleet Quota Display

**Self-hosted quota monitoring and routing control for pools of AI subscription accounts behind CLIProxy and LiteLLM.**

<a href="LICENSE"><img src="https://img.shields.io/badge/license-BUSL--1.1-blue" alt="BUSL-1.1 License" /></a>
<img src="https://img.shields.io/badge/Docker-ghcr.io%2Fcaldvik%2Ffqd-2496ed?logo=docker&logoColor=white" alt="Docker image" />
<img src="https://img.shields.io/badge/Gateways-CLIProxy%20·%20LiteLLM-38bdf8" alt="Supported gateways" />
<br/><br/>
<img src="docs/screenshots/overview.png" width="92%" alt="FQD Overview: exhausted-account banner, four summary tiles, headroom by provider, LiteLLM Direct endpoints, and the Needs attention list" />
<sub>The Overview page, shown with sample accounts.</sub>
</div>

---

## What FQD does

If you route coding agents through a pool of subscription accounts (Google Antigravity, Claude, ChatGPT/Codex, Gemini CLI) with [CLIProxy](https://github.com/router-for-me/CLIProxyAPI) or [LiteLLM](https://github.com/BerriAI/litellm), FQD shows how much quota each account has left and can take accounts out of the pool before they run dry.
- **Every quota window a provider reports**, with reset countdowns: 5-hour and weekly limits, per-model windows (Claude Opus / Sonnet, Antigravity Gemini and Claude/GPT), monthly or daily limits for other services.
- **One status per account, the same on every page**, decided by your routing policy:

  | Status | Meaning |
  | :--- | :--- |
  | Healthy | Tightest window above the policy's drain level |
  | Tight | At or below the drain level: running low |
  | Exhausted | At or below the hard stop, or rate-limited, while still in the pool: callers may get 429 errors |
  | Cooldown | Out of the CLIProxy pool, taken out by FQD's policy or by an operator |

- **Routing control for CLIProxy.** In `enforce` mode FQD drains accounts that are running low and disables exhausted ones, then brings them back after their quota resets. See [Routing policy and enforce mode](#routing-policy-and-enforce-mode).
- **Unified usage, cache savings, and spend.** One deduplicated report across CLIProxy (`cpa_usage`, including `cache_read_tokens`, `cache_creation_tokens`, `ttft_ms`, `latency_ms`, and `429`/`5xx` status breakdown), Local Linux CLI/AGY (`local_usage` with uncached input normalization), and LiteLLM (`prompt_caching_savings_spend`, virtual keys via `breakdown.api_keys`, and daily trends), stored in SQLite with OpenRouter model pricing, per-account `5h`/`24h`/`7d`/`30d` breakdowns, reset-period history, and provider/account allowance comparison charts.
- **In-app alert log** recording when an account gets tight or exhausted, recovers, or needs signing in again.
- **Machine-readable output & pool control.** `GET /api/quota`, `GET /api/quota/providers` (per-provider remaining %, `5h`/`7d` averages, per-bucket reset times, operational counts, and pool filtering via `linuxUser`/`excludeLinuxUser`/`maxAgeSeconds`), `GET /api/quota/recommend` (ranked candidate selection with optional IP allowlist or scoped Node Tokens), `POST /api/quota/report-error` (advisory TTL cooldowns), and `GET /metrics` (Prometheus).

### When to use FQD

Use FQD when you run a pool of AI subscription accounts (Claude, ChatGPT/Codex, Antigravity, Gemini CLI) behind CLIProxy or LiteLLM, want to drain accounts before they hit 429s, or need unified token/cache/spend tracking across CLIProxy, LiteLLM, and local Linux CLI/IDE sessions. If you only use a single pay-as-you-go API key with no subscription pool, LiteLLM's built-in dashboard alone is simpler.

### Data honesty

FQD never invents numbers. Percentages come from the providers' own usage endpoints; burn rates and exhaustion times are derived from how those percentages change between polls. When a provider does not report a window or a reset time, FQD says "not reported" rather than showing a placeholder. Quota polling only reads usage endpoints and never sends prompts.

---

## Quick start

### Docker

```bash
docker run -d --name fqd -p 1455:1455 \
  -e ADMIN_PASSWORD="$(openssl rand -hex 32)" \
  -e APP_SECRET="$(openssl rand -hex 32)" \
  -v fqd-data:/app/data \
  ghcr.io/caldvik/fqd:latest
```

Open `http://localhost:1455` and sign in with `ADMIN_PASSWORD`. FQD refuses to start with weak or placeholder secrets.

Keep `APP_SECRET` safe: it encrypts the stored account credentials, and changing it makes them unreadable.

### Docker Compose (with HTTPS)

```bash
git clone https://github.com/caldvik/FQD.git
cd FQD
cp .env.example .env            # set ADMIN_PASSWORD, APP_SECRET, SITE_ADDRESS
mkdir -p data && sudo chown -R 1000:1000 data

docker compose --profile public up -d     # public DNS name, Let's Encrypt certificate
docker compose --profile internal up -d   # LAN address, Caddy's internal CA
docker compose --profile direct up -d     # plain HTTP on PORT, behind your own proxy
```

`deploy/` also contains a systemd unit and an nginx example for running without Docker.

### Connecting gateways

All integrations are configured through environment variables; see [`.env.example`](.env.example) for the full list.

| Integration | Variables | Notes |
| :--- | :--- | :--- |
| CLIProxy | `CPA_BASE_URL`, `CPA_MANAGEMENT_KEY` | Account discovery, quota and routing. Plain `http://` is accepted only for loopback and private-network addresses. |
| CLIProxy request counts | `CPA_USAGE_POLL_SEC` | Needs `usage-statistics-enabled` in the CLIProxy config (v8+). |
| Routing policy | `CPA_WATERMARK_POLICY_FILE` | YAML with the status levels, account tiers and routing mode; see [`deploy/policy.example.yaml`](deploy/policy.example.yaml). Without a file FQD uses the defaults shown there. |
| Routing mode | `CPA_ROUTING_MODE` | `off`, `shadow` or `enforce`. Overrides the mode in the policy file. |
| LiteLLM | `LITELLM_URL`, `LITELLM_KEY` | Usage by alias, model and provider. Use a read-only key (see below), never your master key. |
| Local Linux Ingest | `LOCAL_INGEST_TOKEN` | Bearer token (at least 24 characters) for the `/api/local/*` endpoints used by Linux workstations/servers (see [`docs/local-linux-setup.md`](docs/local-linux-setup.md)). |

Accounts that CLIProxy does not serve can be added directly from the Accounts page; FQD then signs in and polls them itself.

FQD only reads LiteLLM's daily usage summary and model list; it never creates keys, changes settings or sends requests through your models, and the key is sent only to `LITELLM_URL`. Create a read-only user for it:

```bash
curl -X POST http://<litellm>:4000/user/new \
  -H "Authorization: Bearer MASTER_KEY" -H "Content-Type: application/json" \
  -d '{"user_role": "proxy_admin_viewer", "user_alias": "fqd-telemetry"}'
```

### Choosing how FQD tracks usage

FQD supports four complementary tracking patterns depending on where your accounts live and how you want them managed:

| Situation | Mode / Source | How it works |
| :--- | :--- | :--- |
| **Shared CLIProxy pool (`cpa`) with active weight routing** | `CPA_BASE_URL` + auto polling + `CPA_ROUTING_MODE=enforce` | FQD discovers accounts from CLIProxy, polls their quota on a schedule, and adjusts weights/cooldowns automatically. |
| **Shared CLIProxy pool (`cpa`) in observe-only or manual mode** | `CPA_BASE_URL` + `CPA_ROUTING_MODE=shadow` (and optionally `manual` polling + `Active-only CPA polling` in Settings) | FQD displays quota and shadow routing decisions without modifying CLIProxy weights. In `manual` polling mode, FQD pauses upstream quota probes while continuing to record token/request usage; **Active-only CPA polling** skips idle CPA accounts with no recent CLIProxy traffic. |
| **Gateway / API-key spend & token telemetry** | `LITELLM_URL` + `LITELLM_KEY` | FQD reads LiteLLM's daily usage summary and model list by alias, model, and provider. |
| **Local or multi-user Linux CLI/IDE accounts (`local_linux`)** | `LOCAL_INGEST_TOKEN` + [`scripts/setup-linux-reporter.sh`](scripts/setup-linux-reporter.sh) | Event-driven, zero-polling pushes triggered by hooks in Antigravity (`~/.gemini/config/hooks.json`), Gemini CLI (`~/.gemini/settings.json`), and Codex CLI (`~/.codex/config.toml`). For Antigravity, the reporter reads quota only via the `agy` CLI (never direct Google OAuth/API calls). Accounts are **read-only** in FQD (never polled or routed by CLIProxy); pausing an account in FQD creates local cooldown marker files (`~/.cache/fqd-cooldown-<provider>.{json,txt}`) for Linux users. |

To set up the event-driven Linux reporter on a single- or multi-user Linux host (leaves Claude Code untouched by default so CLIProxy remains the source of truth for `claude` pools; pass `--with-claude` only if you also want local Claude Code hooks):

```bash
sudo bash scripts/setup-linux-reporter.sh \
  --fqd-url https://192.0.2.10 \
  --token "$LOCAL_INGEST_TOKEN" \
  --ca-cert /path/to/caddy-root.crt \
  --users user1,user2
```

**Antigravity (`agy`) via the Linux reporter:** On a `local_linux` account, Antigravity quota is read only by running the `agy` CLI (`agy -p /usage`), never by calling Google APIs directly, so `agy` must be installed and signed in for each Linux user. `scripts/setup-linux-reporter.sh` creates `/var/lib/fqd/agy` (or `--state-dir`, mode `2770`, pre-creating `0660` lock files), writes `/etc/fqd/agy-lock.conf` (`0644`, `FQD_AGY_STATE_DIR=...`) for external lock consumers, and records `--users` in `/etc/fqd/agy-users.conf`. See [`docs/local-linux-setup.md`](docs/local-linux-setup.md) for requirements, debounce and pacing behavior, external lock protocol, and optional `systemd --user` credential watchers.

**SQLite storage & pricing:** FQD persists raw per-request records (`cpa_usage` and `local_usage`) for **30 days**, and archives completed `5h`/`7d` reset cycles (`usage_window_history`) plus LiteLLM daily summaries (`litellm_daily_usage`) for **180 days** by default (configurable in **Settings**). Token pricing is fetched from OpenRouter's public `/api/v1/models` catalog and cached in SQLite (`model_rates`, 24h TTL); models without a published rate display `—`.

---

## UI tour

FQD has four pages. Start on **Overview**: it answers whether anything needs you, and every number on it opens the page that explains it, already filtered to what you clicked. One account opens in a side panel without leaving the page. Filters live in the URL, so the browser's Back button works and a filtered view can be bookmarked or shared.

### Overview

- **Status banners.** FQD surfaces two dismissible banners at the top of Overview when accounts need immediate attention:
  - **Exhausted warning:** Accounts out of quota that are still in the pool, and when the next one resets. Click it to see those accounts, or dismiss it until the exhausted set changes.
  - **TOS / restriction notice:** Accounts flagged with a provider TOS notice (for example, Google 403 TOS notices), noting that routing and quota polling are paused in cooldown to protect them.
- **Four tiles.** Number of accounts, average 5-hour and weekly headroom (with the lowest account), and 7-day usage (requests, API spend, cache savings, and local turns). Each opens Accounts or Usage, sorted or filtered to match.
- **Headroom by provider.** One row per pooled provider family, with provider signature colors (`#1a73e8` Google, `#d97757` Anthropic, `#10a37f` OpenAI), `5h` and `7d` pool averages, and **5-block stepped bars** (`Left = 5h`, `Right = 7d`, 20% per block; switching to amber/red/blue/pink on low, exhausted, cooldown, or TOS). Click a bar to open that account, click the row to expand its accounts inline, or click the usage summary to open Usage filtered to that provider.
- **API Endpoints (LiteLLM Direct).** Dedicated rows for direct-only LiteLLM models (such as DeepSeek or direct OpenAI keys) showing active model chips, token mix bar (`Input / Cache / Output`), cache hit %, failure rate, and effective `$/1M` rate.
- **Needs attention.** Lists `exhausted`, `tos`, `quarantined`, `needs_verification`, and `reauth` accounts sorted by tightest remaining quota, each with the reason and reset time in plain words.

### Accounts

<img src="docs/screenshots/accounts.png" width="92%" alt="Accounts page filtered to accounts that need attention, opened from the Overview" />

Every account in one list. Filter by status (including **In use**) or provider, search by name, email, slot, provider or model, sort by any column, and switch between the table and a card per account. The **Updated** column shows when each account last reported; an old time is normal for an idle account and triggers no extra checks. Accounts with an active session show an **In use** marker, status badges explain themselves on hover, and **Local Push** marks host-pushed `local_linux` accounts. When you arrive from the Overview, a bar at the top shows what you clicked; remove a filter there or go back.

### Account panel

<img src="docs/screenshots/account-panel.png" width="92%" alt="Account panel with one bar per quota window, 5h/24h/7d/30d usage selector, current reset period burn and reset history" />

Click any account to open it. The panel shows:

- **Why it has its status**, in the status badge's hover tooltip.
- **Locked accounts** (`needs verification`, `quarantined`, `re-auth required`) show a lock banner with recovery steps for that lock and an **I verified it — check once** button, which runs one fresh check of that account. Healthy accounts never show it. On `local_linux` accounts the button appears only for Antigravity accounts whose host is running the check-once listener (see [`docs/local-linux-setup.md`](docs/local-linux-setup.md#5-on-demand-check-once-recovery-fqd-check-onceservice)).
- **One bar per quota window the provider reports**, in the provider's order and with its own labels.
- **Traffic & usage (`5h` / `24h` / `7d` / `30d`)** from SQLite (`cpa_usage` or `local_usage`): requests/turns, tokens, OpenRouter-priced API-equivalent value (`—` if unpriced), and per-model breakdown, plus live CLIProxy status and last-hour counters.
- **Current reset period burn & Reset period history:** Exact tokens and requests burned in the active 5-hour and 7-day windows, plus a collapsible archive of completed reset cycles (`usage_window_history`) to track subscription allowance consistency over time.
- **Display name.** Click the pencil next to the name to rename the account in FQD.
- **Actions that apply to this account.** For CLIProxy accounts, **Cooldown** takes the account out of the pool immediately (weight 0 and disabled, in any routing mode) for 24 hours, and **Return to rotation** brings it back early. For accounts added directly in FQD, **Reconnect** signs in again and **Delete** removes the account and its stored credentials. For `local_linux` accounts, **Pause** and **Cooldown (1h)** / **Release Hold** (timed holds via `/api/cpa/hold` or `/api/accounts/:id/hold`) create local cooldown markers on the Linux host.

### Usage

<img src="docs/screenshots/usage.png" width="92%" alt="Unified Usage page with range, view, provider and source filters, summary tiles and deduplicated account table" />

One unified report across **CLIProxy**, **Local Push**, and **LiteLLM** with top-level filters for **Range** (`5 hours`, `Today (24h)`, `7 days`, `30 days`), **View** (`By account`, `By model / alias`, `By LiteLLM key`, `Quota allowances`), **Provider**, and **Source** (`All sources`, `CLIProxy`, `Local Push`, `LiteLLM`; `LiteLLM` is not offered in **Quota allowances**, which covers only per-account quota).

- **Daily token mix (7d / 30d UTC):** Deduplicated stacked daily bar chart (`Input`, `Cache Read`, `Output`) across all three sources.
- **By account:** Lists all CLIProxy and Local Linux accounts (`user@host`) alongside direct-only LiteLLM models without double-counting `LiteLLM → CLIProxy` traffic. Shows `In / Out`, `Cache Hit %`, `Est. value` + `+$ saved by cache`, `TTFT`, and `429`/`5xx` error counts. Click any row to expand its per-model `In / Cache / Out` mix bar or jump to its Account panel.
- **By model / alias:** Shows every model and direct alias across the fleet with `In / Out`, `Cache Hit %`, `$/1M` effective rate, and expandable per-account shares.
- **By LiteLLM key:** Breaks down spend, requests, failures, `In / Out`, `Cache Hit %`, average response latency, and cache savings per LiteLLM virtual API key (`breakdown.api_keys`).
- **Quota allowances (charts):**

<img src="docs/screenshots/usage-allowances.png" width="92%" alt="Quota allowances view showing Provider allowance comparison, Per-account quota allowance, and Cycle-over-cycle trend charts" />

  1. **Provider allowance comparison (`5h` / `7d`):** Median projected/current vs. peak observed tokens per provider.
  2. **Per-account quota allowance (`5h` / `7d`):** Solid burned tokens plus faded projected full-cycle allowance (`burned / % used`), clickable to open the Account panel.
  3. **Cycle-over-cycle trend:** Tracks tokens and requests across successive `5h` or `7d` reset cycles to spot subscription allowance changes.

### Settings

<img src="docs/screenshots/settings.png" width="92%" alt="Settings page with compact System Status bar, CLIProxy Routing card with Drain One at a Time preset, Quota Sync & Data, and Remote Machines & Agent API" />

- **System Status bar:** Compact 3-pill status strip for **CLIProxy**, **LiteLLM**, and **Local Linux**; click any pill to inspect its connection URL, active routing strategy, or last sync time.
- **CLIProxy Routing:** Master `Off | Observe | Enforce` segmented toggle and `Save policy` button, three one-click strategy presets (**Drain One at a Time**, **Spread by Urgency**, and **Balanced**), interactive **Spillover & Cutoff Thresholds** sliders (`5–50%` spillover, `0–15%` hard-stop where `0%` lets the active session finish to preserve prompt cache hits), linked **Managed CLIProxy Providers** checkboxes, 1-click *Re-manage all* for unmanaged CLIProxy accounts, and collapsible **Advanced routing thresholds**.
- **Quota Sync & Data:** **CLIProxy quota sync** interval (`Manual only` with preserved auto interval and local `.jsonl`/CLIProxy log continuity, or `5m`–`60m`) + **Sync now**, **Skip idle CLIProxy accounts**, and **Cycle history retention** (`30`–`730` days, default `180` days; raw per-request logs retained `30` days in SQLite).
- **Remote Machines & Agent API:** **Trusted LAN IPs** read-only IP/CIDR allowlist and revocable **Machine tokens** for dev machines and coding agents.

The green/amber/red dots next to **CLIProxy**, **LiteLLM**, and **Local Push** at the top of every page link directly to their corresponding service pill in **System Status**.

---

## Routing policy and enforce mode

FQD always computes a status for every account. Whether it also changes routing in CLIProxy depends on the routing mode:

| Mode | What FQD does |
| :--- | :--- |
| `off` | Leaves routing alone. |
| `shadow` (default) | Works out what it would change and records it, without touching CLIProxy. |
| `enforce` | Changes CLIProxy weights: drains accounts that are running low (weight 1, so sessions in progress finish while new sessions go elsewhere), disables exhausted ones (weight 0 and disabled), and restores them directly to full weight (100) after they recover. |

### Turning on enforce mode

1. **Switch CLIProxy to weighted round-robin.** FQD steers traffic by changing each credential's weight, and CLIProxy only honours weights with this strategy. In CLIProxy's `config.yaml`:

   ```yaml
   routing:
     strategy: "weighted-round-robin"   # not "round-robin" or "fill-first"
   ```

   Restart CLIProxy. Every credential starts with weight 1, so traffic is shared exactly as before until FQD changes a weight. Session affinity settings keep working.

2. **Configure your routing policy in Settings** (or edit a YAML file). Open **Settings → CLIProxy Routing** to pick a preset (*Drain One at a Time*, *Spread by Urgency*, or *Balanced*), switch the master `Off | Observe | Enforce` mode, adjust spillover / hard-stop percentages with sliders, and choose which linked providers to enforce — FQD validates, writes `watermark-policy.yaml` atomically, and hot-reloads immediately without a restart. (You can also edit the file pointed to by `CPA_WATERMARK_POLICY_FILE` directly; see [`deploy/policy.example.yaml`](deploy/policy.example.yaml).)

   - **`drain_one` ("Drain One at a Time", recommended):** Picks one Primary account (`W=100`, highest weekly reset urgency) and keeps healthy standby accounts at `W=1` (`minStandbyWeight: 1`). When the Primary drops to `≤ drainPct` (default `20%`), it enters `drain` (`W=1`) and the next-highest-urgency healthy account is immediately promoted to Primary (`W=100`), spilling new sessions and subagents to `#2` while `#1`'s in-flight session keeps its prompt cache. With `hardStopPct: 0`, `#1` finishes its active session down to `0%` before entering `hard_stop` (`W=0`).
   - **`burn_urgency` ("Spread by Urgency"):** Shares traffic across all healthy accounts using quantized weights proportional to weekly reset urgency, with an optional final extraction window before weekly reset (`drainPct: 20%`, `hardStopPct: 5%`).
   - **`balanced` ("Balanced"):** Even round-robin across all healthy accounts (`W=100`), draining at `≤ 20%` and hard-stopping at `≤ 5%`.

3. **Watch it in `shadow` first.** Leave the mode at `shadow` for a while and check that the statuses on Accounts match what you expect.

4. **Set the mode to `enforce`**, in the policy file (`mode: enforce`) or with `CPA_ROUTING_MODE=enforce`.

If the mode is `enforce` but CLIProxy's strategy is not `weighted-round-robin`, FQD does not change any weights. Settings shows **enforce (paused)** with a notice, and the server log says so:

<img src="docs/screenshots/settings-enforce-paused.png" width="70%" alt="Settings showing enforce mode paused because CLIProxy uses round-robin" />

**Cooldown** in the account panel does not depend on the strategy: it disables the credential in CLIProxy directly, in any mode.

### Status levels and tiers

The policy sets two levels per tier, as percent of quota left in an account's tightest window:

| Level | Policy key | Status | In enforce mode | Bare-YAML fallback: Pro | Bare-YAML fallback: Non-Pro |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Drain | `drainPct` | Tight | Weight 1 | 20% | 40% |
| Hard stop | `hardStopPct` | Exhausted | Weight 0, disabled | 2% | 5% |

Note that `hardStopPct: 2%` (Pro) / `5%` (Non-Pro) is the bare-YAML fallback when no preset is applied; the **Settings** UI presets set `hardStopPct` to `0%` (`drain_one`, so the active session finishes for prompt cache hits) or `5%` (`burn_urgency` and `balanced`).

Each level has a recovery point a little higher (`drainRecoveryPct`, `hardStopRecoveryPct`) so accounts do not flap in and out. FQD also stops an account early when its current burn rate would cross the hard stop before the next check. The same levels drive the status badges, bar colours and in-app alert log, so what you see is what FQD does.

**Tiers** are FQD's own, not the provider's plans. Pro accounts serve traffic first. Non-Pro accounts are a fallback pool: they take traffic only when no Pro account of the same provider can, and they are allowed to run lower. Classification rules in the policy assign the tier by matching CLIProxy's credential file name, for any provider:

```yaml
classificationRules:
  - pattern: "*claude*"         # glob on the CLIProxy auth file name; first match wins
    provider: anthropic
    tier: non_pro
    modality: subscription_pool
    managed: true               # false = FQD never changes this account's weight
```

Without classification rules, every CLIProxy account is a managed Pro account. Once you write your own list, accounts that match none of your rules are left unmanaged.

---

## Supported providers

| Provider | Windows read | Sign-in |
| :--- | :--- | :--- |
| Google Antigravity | 5-hour and weekly, per model family | Google OAuth |
| Claude (Pro / Max / Team) | 5-hour session and 7-day | Claude OAuth or session cookie |
| ChatGPT / Codex | 5-hour and weekly Codex limits, credits | ChatGPT OAuth or session cookie |
| Gemini CLI | Session and weekly | CLIProxy / Local Linux |
| LiteLLM / OpenCode Go models (DeepSeek, GLM, Kimi, etc.) | Usage, requests, tokens, and spend | LiteLLM `/user/daily/activity` + `/model/info` |

Accounts discovered through CLIProxy are matched to these providers automatically.

---

## API and metrics

Read endpoints accept `Authorization: Bearer $API_TOKEN`, a revocable **Machine token**, `LOCAL_INGEST_TOKEN`, a signed-in browser session, or an allowlisted IP/CIDR when **Remote Machines & Agent API → Trusted LAN IPs** is set to **IP Allowlist** in Settings (`/metrics` remains Bearer-only).

| Endpoint | Auth | Notes |
| :--- | :--- | :--- |
| `GET /api/health` | None | Unauthenticated liveness probe; returns `{ "ok": true }`. |
| `GET /api/quota` | `API_TOKEN` / Node Token / `LOCAL_INGEST_TOKEN` / IP Allowlist | Filters: `provider` (`claude`, `chatgpt`/`codex`, `gemini`, `antigravity`/`agy`), `source`, `account`, `email`, `linuxUser`, `linuxHost`, `model`, `minRemainingPct`. Supports `ETag` / `If-None-Match`. |
| `GET /api/quota/providers` | `API_TOKEN` / Node Token / `LOCAL_INGEST_TOKEN` / IP Allowlist | Per-provider remaining %, `5h`/`7d` averages, per-bucket reset times, operational counts, and pool filters (`provider`, `source`, `account`, `email`, `linuxUser`, `excludeLinuxUser`, `linuxHost`, `model`, `maxAgeSeconds`). Supports `ETag` / `If-None-Match`. |
| `GET /api/quota/recommend` | `API_TOKEN` / Node Token / `LOCAL_INGEST_TOKEN` / IP Allowlist | Returns `{ recommended, candidates, candidatesCount }` (`?limit=1..20`) with `target` routing metadata; excludes held, cooldown, and stale accounts (and `local_linux` unless `source=local_linux` or `linuxHost`/`linuxUser` matches). |
| `POST /api/quota/report-error` | `API_TOKEN` / Node Token / `LOCAL_INGEST_TOKEN` / IP Allowlist (JSON same-origin) | Advisory-only TTL cooldown (`30–900s`) for `401`/`403`/`429`/`5xx` without writing to CLIProxy. |
| `GET /api/incidents` | `API_TOKEN` / Node Token / `LOCAL_INGEST_TOKEN` / IP Allowlist | Block log of `needs_verification` / `quarantined` / `reauth_required` incidents per account (`?accountId=`, `?openOnly=true`, `?limit=1..200`, default 50). |
| `GET /api/usage` | `API_TOKEN` | Unified deduplicated usage across CLIProxy, Local CLI/AGY, and LiteLLM (`?range=5h\|24h\|7d\|30d`). |
| `GET /api/usage/allowances` | `API_TOKEN` | Provider `5h`/`7d` medians & peaks, per-account burn vs. projected full-cycle allowance, and cycle-over-cycle trend. |
| `GET /api/accounts/:id/usage` | `API_TOKEN` | Per-account `5h`/`24h`/`7d`/`30d` totals, current reset-period burn, and completed reset-period history. |
| `POST /api/accounts/:id/check-once` | `API_TOKEN` | One fresh check of one locked account (`needs_verification` / `quarantined` / `reauth_required`), only on request; `400` if the account is not locked, `409` while a check is pending, `429` within the per-account cooldown (default 60s). Direct accounts are checked immediately (`mode: "direct"`); `local_linux` accounts are queued for their reporter (`mode: "queued"`). |
| `POST /api/cpa/hold` / `POST /api/accounts/:id/hold` | `API_TOKEN` | Timed `airgap` / `quarantine` / `none` holds (`ttlSeconds` `60s`–`30d`) across CPA, native, and `local_linux` accounts. |
| `GET/PUT /api/cpa/policy` | `API_TOKEN` | Read or update the watermark / token-maximizing routing policy (validated, atomically saved to `watermark-policy.yaml`, and hot-reloaded); also reports any active `unmanaged` CLIProxy accounts. |
| `POST /api/cpa/manage` | `API_TOKEN` | Re-enables watermark management (`managed: true`) and syncs `applied` weights for unmanaged CLIProxy accounts. |
| `GET/POST/DELETE /api/nodes/tokens` | `API_TOKEN` | List, create, and revoke scoped Bearer tokens for non-allowlisted nodes. |
| `POST /api/sessions/revoke-all` | Session / `API_TOKEN` | Bumps the session epoch to invalidate all active browser session cookies immediately and clears the caller's cookie. |
| `POST /api/local/quota` | `LOCAL_INGEST_TOKEN` / Node Token | Event-driven push for local Linux quota buckets + optional `usageEvents` batch; `status` must be a known status (including `needs_verification`) or the push is rejected with `400`; optional `sessionActive` (`true`/`false`) and `sessionLabel` drive the **In use** marker (also accepted by `/api/local/usage`); returns `pollingMode`, `netDebounceSec`, `paused`, and `holdExpiresAt`. |
| `POST /api/local/usage` | `LOCAL_INGEST_TOKEN` / Node Token | Event-driven push for local Linux token/turn usage events (`local_usage`). |
| `GET /api/local/check-requests` | `LOCAL_INGEST_TOKEN` / Node Token | Pending check-once requests (under 10 minutes old) for locked `local_linux` accounts (`?linuxHost=`). |
| `GET /api/local/check-requests/stream` | `LOCAL_INGEST_TOKEN` / Node Token | Server-Sent Events stream of `check-once` events for one host (`?linuxHost=` required); an open stream marks that host's Antigravity accounts as check-once capable. |
| `GET /metrics` | `METRICS_TOKEN`, or `API_TOKEN` if unset | Returns 404 when neither token is configured. Bearer only; cookies are rejected. |

### `GET /api/quota`, `GET /api/quota/providers`, and `GET /api/quota/recommend`

Agents can query FQD directly instead of polling upstream providers (100% passive in-memory reads over `QuotaCache`):

```bash
# Check per-provider remaining quota (excluding non-pool users, filtered to a model)
curl -H "Authorization: Bearer $API_TOKEN" \
  "http://localhost:1455/api/quota/providers?provider=antigravity&model=gemini-2.5-pro&excludeLinuxUser=svc-runner"

# Check a specific account + model (maps model to its exact window, e.g. gemini_5h/gemini_weekly)
curl -H "Authorization: Bearer $API_TOKEN" \
  "http://localhost:1455/api/quota?email=alex.dev@example.com&model=gemini-2.5-pro"

# Pick the best available account for a model with at least 25% remaining
curl -H "Authorization: Bearer $API_TOKEN" \
  "http://localhost:1455/api/quota/recommend?provider=antigravity&model=gemini-2.5-pro&minRemainingPct=25"
```

Response (one account shown):

```json
{
  "version": 1,
  "generatedAt": "2026-11-05T07:22:21.251Z",
  "intervalSec": 900,
  "cpa": {
    "enabled": true,
    "lastDiscoveryAt": "2026-11-05T07:21:27.863Z",
    "lastDiscoveryOk": true,
    "routingMode": "shadow",
    "routingBlocked": null
  },
  "accounts": [
    {
      "id": "cpa-89d6c4a459d0b5d9",
      "name": "account-14@example.com",
      "provider": "claude",
      "source": "cpa",
      "cpa": { "authIndex": "89d6c4a459d0b5d9", "name": "account-14@example.com", "linkState": "linked" },
      "email": "account-14@example.com",
      "plan": "oauth",
      "status": "ok",
      "error": null,
      "fetchedAt": "2026-11-05T07:15:54.479Z",
      "ageSeconds": 387,
      "stale": false,
      "headroom": 0.13,
      "effectiveRemainingPct": 13,
      "windows": [
        {
          "id": "five_hour", "type": "session_5h",
          "usedPct": 30, "remainingPct": 70,
          "resetsAt": "2026-11-05T09:00:00.414516+00:00", "resetInSec": 5859,
          "burnPctPerHour": 10, "exhaustAt": "2026-11-05T14:20:50.715Z",
          "exhausted": false, "severity": "normal"
        },
        {
          "id": "seven_day", "type": "weekly_7d",
          "usedPct": 87, "remainingPct": 13,
          "resetsAt": "2026-11-05T13:00:00.414537+00:00", "resetInSec": 20259,
          "burnPctPerHour": 1.8, "exhaustAt": "2026-11-05T14:29:48.775Z",
          "exhausted": false, "severity": "warning"
        }
      ],
      "routing": { "planned": 0, "applied": null, "managed": true, "cooldown": false, "reason": "headroom" }
    }
  ]
}
```

### `GET /metrics`

Every account series carries `provider`, `account`, `auth_index` and `email` labels; window series add `window`.

| Metric | Type | Meaning |
| :--- | :--- | :--- |
| `alt_quota_used_ratio` / `alt_quota_remaining_ratio` | gauge | Fraction of each window used / left |
| `alt_quota_reset_timestamp_seconds` | gauge | When each window resets |
| `alt_quota_burn_ratio_per_hour` | gauge | Observed burn rate per window |
| `alt_quota_exhaust_timestamp_seconds` | gauge | Projected exhaustion time |
| `alt_account_headroom_ratio` | gauge | Headroom score used for routing |
| `alt_account_up` | gauge | 1 when the last poll succeeded and is fresh |
| `alt_account_last_success_timestamp_seconds` | gauge | Last successful poll |
| `alt_cpa_routing_weight` | gauge | Planned and applied CLIProxy weight |
| `alt_cpa_routing_writes_total`, `alt_cpa_routing_blocked` | counter / gauge | Routing write activity and blocks |
| `alt_cpa_credentials`, `alt_cpa_ignored_credentials`, `alt_cpa_requests_total`, `alt_cpa_discovery_last_success_timestamp_seconds` | mixed | CLIProxy discovery health |

The `alt_` metric prefix is retained for backwards compatibility with existing Prometheus dashboards and alert rules.

Example alert:

```yaml
- alert: FleetAccountExhaustingSoon
  expr: alt_quota_exhaust_timestamp_seconds - time() < 3600
  labels: { severity: warning }
```

***
## Security and docs
- **Encrypted credentials.** Stored tokens and cookies are encrypted with AES-256-GCM using a key derived from `APP_SECRET`.
- **Hardened container.** Read-only root filesystem, all Linux capabilities dropped, runs as the non-root `node` user (UID 1000).
- **Outbound guard.** Provider requests resolve hostnames first and refuse private or reserved addresses; CLIProxy and LiteLLM connections go only to the URLs you configure.
- **Sign-in protection.** Constant-time secret comparison, per-address and global throttling, CSRF checks on state-changing requests, optional `ALLOWED_HOSTS`.
- **Supply chain.** Multi-arch images are signed with keyless cosign and published with provenance and SBOM attestations; CI actions are pinned to commit SHAs.

Report vulnerabilities privately; see [CONTRIBUTING.md](CONTRIBUTING.md#reporting-security-issues).

### Documentation

- [Architecture](docs/architecture.md) — process model, SQLite storage, and bundle layout
- [Local Linux setup](docs/local-linux-setup.md) — event-driven reporter, `agy` lock protocol, and `fqd-check-once` service
- [Antigravity ban recovery deploy](docs/agy-ban-recovery-deploy.md) — deploy order and rollback guide
- [Contributing](CONTRIBUTING.md) — workflow, PR guidelines, and security reporting

---

## Development

Requires Node.js 22 or 24 (the server uses the built-in `node:sqlite`); CI tests both.
~~~sh
npm ci --ignore-scripts --legacy-peer-deps
npm run typecheck:all    # shared code, server and web
npm run build            # server/dist/server.mjs and web/dist
npm test                 # full test suite
~~~
***
## License
Licensed under the **Business Source License 1.1** ([LICENSE](LICENSE)), Copyright (c) 2026–2027 Caldvik LLC.

- **Free to use** for individuals and organisations with less than **US$10,000,000** in total annual revenue (90-day grace period after crossing that threshold).
- **Commercial licence required** above US$10,000,000 annual revenue, or to offer the software to third parties as a hosted, managed, or commercial quota-monitoring or AI-gateway-routing service.
- **No AI/ML training:** using the code, documentation, or comments to train, fine-tune, distill, or evaluate any machine-learning model or AI agent, or to build a dataset for such use, is prohibited.
- **Commercial licensing contact:** fqd@caldvik.com
