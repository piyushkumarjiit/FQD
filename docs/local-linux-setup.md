# Event-Driven Local/Remote Linux Account Quota & Usage Tracking

FQD supports tracking quota and local token usage for **multiple Linux user accounts** running `agy` (Antigravity), `codex`, `gemini`, and `claude` CLIs on a shared server or across separate machines—with **zero polling**, **zero billable prompts**, and **native-matching anti-ban safeguards**.

## 1. Server Setup (Docker)

Add a dedicated write-only `LOCAL_INGEST_TOKEN` to FQD's `.env` on the FQD host:

```bash
LOCAL_INGEST_TOKEN="$(openssl rand -hex 32)"
```

`LOCAL_INGEST_TOKEN` is accepted **only** by `POST /api/local/quota` and `POST /api/local/usage`. Do not distribute your main admin `API_TOKEN` to user machines.

> **Trust boundary on shared multi-user servers:** If multiple local Linux users share a single `/etc/fqd/reporter.token` via a Unix group (`fqd-reporters`), any member of that group can technically submit payloads for another `linuxUser` on that host. For untrusted multi-tenant hosts, deploy over HTTPS/Tailscale with per-host or per-user isolation.

## 2. Client Machine / User Setup

1. Copy [`scripts/linux-quota-reporter.mjs`](../scripts/linux-quota-reporter.mjs) to a shared path (e.g. `/usr/local/bin/fqd-quota-reporter.mjs`) and make it executable (`chmod 755`).
2. Store the ingest token in `/etc/fqd/reporter.token` (`chmod 0640`, group `fqd-reporters`, and add monitored Linux users to `fqd-reporters`), or export `LOCAL_INGEST_TOKEN` and `FQD_URL` in each user's shell environment:
   ```bash
   export FQD_URL="https://fqd.internal:1455"   # or Tailscale/LAN URL; defaults to http://127.0.0.1:8795
   export FQD_HOST_LABEL="dev-box-1"            # optional; defaults to os.hostname()
   ```
3. Run the safe hook installer as each Linux user (add `--seed` for an optional one-shot initial push of non-expired local credentials, and `--with-claude` if you also want local Claude Code hooks):
   ```bash
   node /usr/local/bin/fqd-quota-reporter.mjs --install --seed
   ```
   This merges detached hooks into:
   - `~/.gemini/config/hooks.json` (`fqd-quota-reporter.SessionStart`, `fqd-quota-reporter.Stop` for Antigravity / `agy`)
   - `~/.gemini/settings.json` (`hooks.AfterAgent`, `hooks.SessionStart` for Gemini CLI)
   - `~/.codex/config.toml` (`notify = [...]` for Codex CLI)
   - `~/.claude/settings.json` (`hooks.Stop`, `hooks.SessionStart` for Claude Code, only with `--with-claude` or `--providers ...,claude`)

The reporter is **fail-open** and **ban-safe**:
- Runs detached from CLI hooks so terminals never block.
- Uses an atomic lock + pre-fetch state file (`~/.cache/fqd-state-<provider>.json`) with 300s ±20% network debounce (60s for local Codex JSONL).
- Caches Gemini `loadCodeAssist` metadata for 12h, reads only the last 256 KB of Codex `rollout-*.jsonl`, skips expired local tokens, and halts on `401`/`403` until credential `mtime` changes.
- Reads Antigravity quota only through the `agy` CLI (`agy -p /usage`, plus `agy models` cached for 24h), never by calling Google OAuth/APIs directly. Requires `agy` installed on `PATH`, signed in for that Linux user (`~/.gemini/antigravity-cli/antigravity-oauth-token`), and `flock` on the host. Reports on `agy` `SessionStart` and `Stop` hooks (plus `--seed`, `--force`, or `auth_change` runs), debounced at 300s ±20%, and skips live `agy` calls when paused in FQD, set to `manual` polling mode (without `--force`), quarantined, or logged out (which pushes `logged_out` without invoking `agy`). Each live `agy` call holds the shared `live-query.lock` in `$FM_AGY_STATE_DIR` (an absolute path under `/var/lib/firstmate`, `/tmp/fm-agy-pool`, or the system temp directory; default `/var/lib/firstmate/agy-pool` when its `live-query.lock` and `last-live-query` files are writable, otherwise `/tmp/fm-agy-pool`) and is paced `$FM_AGY_PACING_SEC` (default 60s) after another Linux user's query. If `fm-agy-pool.sh` already checked the user within the debounce window, the reporter reuses that state and does not run `agy -p /usage` again.
- Treats an Antigravity account FQD reports as blocked (`needs_verification`, `quarantined`, or `reauth_required`) as sticky: hooks make no live `agy` calls for it, except one `SessionStart` probe that bypasses the pool cache and clears the block only on a clean `/usage` result. The paced recovery timer and its deploy/rollback order are in [Antigravity ban / verification recovery](agy-ban-recovery-deploy.md).

## 3. Optional Credential & Older-Gemini Watchers (`systemd --user`)

To immediately track **login/logout transitions** even before a user sends a prompt, enable a lightweight `systemd --user` path unit (`~/.config/systemd/user/fqd-auth-watch.path` + `.service`) watching **only** credential files:

```ini
# ~/.config/systemd/user/fqd-auth-watch.path
[Unit]
Description=Watch local CLI auth files for login/logout

[Path]
PathChanged=%h/.gemini/antigravity-cli/antigravity-oauth-token
PathChanged=%h/.claude/.credentials.json
PathChanged=%h/.codex/auth.json
PathChanged=%h/.gemini/oauth_creds.json

[Install]
WantedBy=default.target
```

```ini
# ~/.config/systemd/user/fqd-auth-watch.service
[Unit]
Description=Push FQD auth_change event

[Service]
Type=oneshot
Environment=FQD_URL=https://fqd.internal:1455
ExecStart=/bin/bash -c 'for p in antigravity claude codex gemini; do node /usr/local/bin/fqd-quota-reporter.mjs --provider $p --event auth_change; done'
```

If a user's Gemini CLI version does not fire `hooks.AfterAgent`, you can also watch `session-*.json` with `inotifywait`:

```ini
[Unit]
Description=FQD Gemini CLI active-use quota watcher

[Service]
Environment=FQD_URL=https://fqd.internal:1455
ExecStart=/bin/bash -c 'inotifywait -m -r -e close_write "$HOME/.gemini/tmp" --include "session-.*\\.json$" | while read -r _; do node /usr/local/bin/fqd-quota-reporter.mjs --provider gemini; done'
Restart=on-failure

[Install]
WantedBy=default.target
```
