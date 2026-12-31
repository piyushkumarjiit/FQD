# Event-Driven Local/Remote Linux Account Quota & Usage Tracking

FQD supports tracking quota and local token usage for **multiple Linux user accounts** running `agy` (Antigravity), `codex`, `gemini`, and `claude` CLIs on a shared server or across separate machines—with **zero polling**, **zero billable prompts**, and **native-matching anti-ban safeguards**.

## 1. Server Setup (Docker)

Add a dedicated write-only `LOCAL_INGEST_TOKEN` to FQD's `.env` on the FQD host:

```bash
LOCAL_INGEST_TOKEN="$(openssl rand -hex 32)"
```

`LOCAL_INGEST_TOKEN` is accepted **only** by `/api/local/*` endpoints (`POST /api/local/quota`, `POST /api/local/usage`, `GET /api/local/check-requests`, and `GET /api/local/check-requests/stream`). Do not distribute your main admin `API_TOKEN` to user machines.

> **Trust boundary on shared multi-user servers:** If multiple local Linux users share a single `/etc/fqd/reporter.token` via a Unix group (`fqd-reporters`), any member of that group can technically submit payloads for another `linuxUser` on that host. For untrusted multi-tenant hosts, deploy over HTTPS/Tailscale with per-host or per-user isolation.

## 2. Client Machine / User Setup

1. Copy [`scripts/linux-quota-reporter.mjs`](../scripts/linux-quota-reporter.mjs) to a shared path (e.g. `/usr/local/bin/fqd-quota-reporter.mjs`) and make it executable (`chmod 755`).
2. Store the ingest token in `/etc/fqd/reporter.token` (`chmod 0640`, group `fqd-reporters`, and add monitored Linux users to `fqd-reporters`), or export `LOCAL_INGEST_TOKEN` and `FQD_URL` in each user's shell environment:
   ```bash
   export FQD_URL="https://fqd.example.test:1455"   # or Tailscale/LAN URL; defaults to http://127.0.0.1:8795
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
- Reads Antigravity quota only through the `agy` CLI (`agy -p /usage`, plus `agy models` cached for 24h), never by calling Google OAuth/APIs directly. Requires `agy` installed on `PATH`, signed in for that Linux user (`~/.gemini/antigravity-cli/antigravity-oauth-token`), and `flock` on the host. Reports on `agy` `SessionStart` and `Stop` hooks (plus `--seed`, `--force`, or `auth_change` runs), debounced at 300s ±20%, and skips live `agy` calls when paused in FQD, set to `manual` polling mode (without `--force`), quarantined, or logged out (which pushes `logged_out` without invoking `agy`). Each live `agy` call holds the shared `live-query.lock` in `$FQD_AGY_STATE_DIR` (configured in `/etc/fqd/agy-lock.conf` or `FQD_AGY_STATE_DIR`; default `/var/lib/fqd/agy`, mode `2770` `root:<group>`, with `live-query.lock` and `last-live-query` pre-created as `0660` by `scripts/setup-linux-reporter.sh`) with a bounded wait (`FQD_AGY_LOCK_WAIT_SEC`, default `75`s; on timeout the reporter skips the query and reports nothing new) and is paced `FQD_AGY_PACING_SEC` (default `60`s) after another Linux user's query. The reporter never `chmod`s the lock files.
- Optional shared readings cache: if another tool on the host already queries `agy` for the same users, set `FQD_AGY_SHARED_READINGS_DIR` (unset by default) to a directory containing `<linuxUser>.state.json` and `<linuxUser>.models.json`; when unset, the reporter uses only its own cache (`~/.cache/fqd-agy-models.json`).
- Pool user list for `--report-error` and recovery tooling: recorded in `/etc/fqd/agy-users.conf` (from `--users` in `scripts/setup-linux-reporter.sh`, or overridable via `FQD_AGY_USERS_FILE`).
- Treats an Antigravity account FQD reports as blocked (`needs_verification`, `quarantined`, or `reauth_required`) as sticky: hooks make no live `agy` calls for it, except one `SessionStart` probe that bypasses the pool cache and clears the block only on a clean `/usage` result. A bare `401`/`UNAUTHENTICATED` or bare `403` from `agy -p /usage`, with no stronger sign-in or ban evidence, is pushed as a transient `error` (with backoff) rather than a lock, so a temporary Google error does not lock a healthy account. The paced recovery timer and its deploy/rollback order are in [Antigravity ban / verification recovery](agy-ban-recovery-deploy.md).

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
Environment=FQD_URL=https://fqd.example.test:1455
ExecStart=/bin/bash -c 'for p in antigravity claude codex gemini; do node /usr/local/bin/fqd-quota-reporter.mjs --provider $p --event auth_change; done'
```

If a user's Gemini CLI version does not fire `hooks.AfterAgent`, you can also watch `session-*.json` with `inotifywait`:

```ini
[Unit]
Description=FQD Gemini CLI active-use quota watcher

[Service]
Environment=FQD_URL=https://fqd.example.test:1455
ExecStart=/bin/bash -c 'inotifywait -m -r -e close_write "$HOME/.gemini/tmp" --include "session-.*\\.json$" | while read -r _; do node /usr/local/bin/fqd-quota-reporter.mjs --provider gemini; done'
Restart=on-failure

[Install]
WantedBy=default.target
```

## 4. Taking the Shared Antigravity Lock from External Tools

External tools on the same host (such as an account pool manager or CLI wrapper) must coordinate with the reporter so two `agy` quota queries never hit Google for the same host simultaneously:

1. **Discover the lock directory without reading secrets:** source or parse `/etc/fqd/agy-lock.conf` (world-readable `0644`, contains `FQD_AGY_STATE_DIR=/var/lib/fqd/agy` or the `--state-dir` passed to `scripts/setup-linux-reporter.sh`; does not contain `LOCAL_INGEST_TOKEN`).
2. **Acquire `live-query.lock` with a bounded wait:** open `$FQD_AGY_STATE_DIR/live-query.lock` without following symlinks and take an exclusive `flock` with a timeout (e.g. `flock -x -w 75`). Never `chmod` or replace the lock files; if the lock times out, skip the `agy` query rather than running unlocked.
3. **Honor cross-user pacing:** while holding `live-query.lock`, read `$FQD_AGY_STATE_DIR/last-live-query` (`<epoch_sec>\t<linux_user>`). If the previous query was for a different Linux user and `now - epoch_sec < 60`, sleep the remaining seconds before calling `agy`.
4. **Record the query timestamp in place:** after `agy` finishes, overwrite `$FQD_AGY_STATE_DIR/last-live-query` in place (`<epoch_sec>\t<linux_user>\n`) without unlinking or `chmod`ing the file, then release the lock.

## 5. On-Demand Check-Once Recovery (`fqd-check-once@.service`)

When a `local_linux` Antigravity account is locked (`needs_verification`, `quarantined`, or `reauth_required`), the **I verified it — check once** button in the FQD panel is hidden until the host registers check-once capability.

[`scripts/setup-linux-reporter.sh`](../scripts/setup-linux-reporter.sh) installs two root-owned systemd units (with zero polling timers):

- `fqd-check-once-listener.service`: holds a persistent Server-Sent Events (SSE) stream (`GET /api/local/check-requests/stream?linuxHost=...`) authenticated with `LOCAL_INGEST_TOKEN`. Connecting registers the host as check-once capable so the button appears in the UI. When an operator clicks **I verified it — check once**, FQD pushes a `check-once` event over the stream, and the listener validates `linuxUser` against `/etc/fqd/agy-users.conf` and runs `systemctl start --no-block fqd-check-once@<user>.service`.
- `fqd-check-once@.service`: a systemd template (`User=%i`, `Type=oneshot`, `SuccessExitStatus=0 10 11`) that runs `fqd-quota-reporter.mjs --recover-blocked --provider antigravity --recovery-probe` as that pool user under the shared `live-query.lock` and pushes the result (`ok`, still-locked, or `error` with `recoveryProbe: true`) back to FQD.
