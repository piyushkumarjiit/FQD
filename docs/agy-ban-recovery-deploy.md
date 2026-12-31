# Antigravity Ban / Verification Recovery Deployment & Rollback

## Strict Deploy Order

**FQD server MUST be upgraded before installing the updated reporter, recovery driver, or pool callout.**

1. **Upgrade & verify FQD server (`192.168.2.184`) first:**
   - Pull merged `origin/main` (record the commit SHA), run `npm run build`, and restart the `fqd` service (`account_incidents` table and indexes auto-create via `CREATE TABLE IF NOT EXISTS`).
   - Verify unknown-status guard (`POST /api/local/quota` with `status: "bogus"` returns `400`) and `needs_verification` round-trip using a dummy `linuxUser`, then delete the dummy account (`DELETE /api/accounts/<id>`).

2. **Pre-create shared pacing lock files (or run `scripts/setup-linux-reporter.sh`):**
   ```bash
   sudo install -d -m 2770 -o root -g agents /var/lib/fqd/agy
   sudo touch /var/lib/fqd/agy/live-query.lock /var/lib/fqd/agy/last-live-query
   sudo chown root:agents /var/lib/fqd/agy/live-query.lock /var/lib/fqd/agy/last-live-query
   sudo chmod 0660 /var/lib/fqd/agy/live-query.lock /var/lib/fqd/agy/last-live-query
   ```

3. **Install updated reporter and recovery driver from a clean checkout at the merged `origin/main` SHA:**
   ```bash
   sudo install -m 0755 <checkout>/scripts/linux-quota-reporter.mjs /usr/local/bin/fqd-quota-reporter.mjs
   sudo install -m 0755 <checkout>/scripts/fqd-agy-recovery-driver.mjs /usr/local/bin/fqd-agy-recovery-driver.mjs
   ```

4. **Deploy pool callout & lock integration:**
   - External tools should read `FQD_AGY_STATE_DIR` from `/etc/fqd/agy-lock.conf` and wait on `live-query.lock` (see `docs/local-linux-setup.md`).

5. **Install & enable systemd recovery timer on `192.168.2.162`:**
   ```bash
   sudo install -m 0644 <checkout>/deploy/fqd-agy-recovery.service /etc/systemd/system/
   sudo install -m 0644 <checkout>/deploy/fqd-agy-recovery.timer /etc/systemd/system/
   sudo systemctl daemon-reload && sudo systemctl enable --now fqd-agy-recovery.timer
   ```
   Before enabling, set `User=`/`Group=` in the unit (shipped as the placeholder `fqd-worker`) to a local worker user that is a member of the lock directory's group. The driver reads `FQD_URL`, `FQD_HOST_LABEL` (or `LINUX_HOST`), `FQD_CA_CERT` (or `NODE_EXTRA_CA_CERTS`), `FQD_AGY_STATE_DIR` (default `/var/lib/fqd/agy`, where it keeps `recovery.json`), and `FQD_AGY_USERS_FILE` (default `/etc/fqd/agy-users.conf`) from `/etc/fqd/agy-lock.conf`, then `/etc/fqd/reporter.env`, then `~/.config/fqd/ingest.env`, then `~/.config/fqd/reporter.json`, then the process environment (later sources win). `FQD_URL` defaults to `http://127.0.0.1:8795`, so set it on the pool host. A CA file outside `~/.config`, `/etc/fqd`, `/etc/ssl`, `/etc/pki`, or `/usr/local/share/ca-certificates` is ignored. When no CA is set, the driver looks for `~/.config/fqd/caddy-root.crt` and then `/etc/fqd/caddy-root.crt`. Set the host label to the same `linuxHost` the reporter pushes, or the driver will not find the pool accounts.

## Rollback Procedure

Before downgrading FQD to a version that does not know `needs_verification`:

1. Stop and disable `fqd-agy-recovery.timer` on the pool host:
   ```bash
   sudo systemctl disable --now fqd-agy-recovery.timer
   ```
2. Convert all `needs_verification` accounts to `quarantined` so an older `evaluateAccountOperational()` never treats them as operational:
   ```sql
   UPDATE accounts
   SET last_status = 'quarantined',
       latest_snapshot = json_set(latest_snapshot, '$.status', 'quarantined')
   WHERE last_status = 'needs_verification';
   ```
   (Alternatively, push `status: 'quarantined'` via `POST /api/local/quota` for each affected user.)
