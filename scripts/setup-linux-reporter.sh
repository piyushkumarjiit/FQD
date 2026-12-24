#!/usr/bin/env bash
# Setup script for the FQD event-driven Linux quota & usage reporter.
# Installs /usr/local/bin/fqd-quota-reporter.mjs, /etc/fqd/reporter.env (shared
# via group 'agents'), /etc/fqd/agy-lock.conf (0644), /etc/fqd/agy-users.conf,
# the shared Antigravity lock directory (/var/lib/fqd/agy), optional Caddy root CA,
# and detached CLI/IDE hooks for Antigravity (agy), Gemini CLI, and Codex CLI
# (plus Claude Code only when --with-claude is passed).
set -euo pipefail

FQD_URL=""
TOKEN=""
CA_CERT=""
LINUX_HOST="$(hostname -f 2>/dev/null || hostname)"
USERS=""
GROUP_NAME="agents"
AGY_STATE_DIR="/var/lib/fqd/agy"
WITH_CLAUDE=0
SEED=0

ETC_DIR="${FQD_SETUP_ETC_DIR:-/etc/fqd}"
BIN_DIR="${FQD_SETUP_BIN_DIR:-/usr/local/bin}"
TEST_MODE="${FQD_SETUP_TEST_MODE:-0}"
if [[ -n "${FQD_SETUP_SYSTEMD_DIR:-}" ]]; then
  SYSTEMD_DIR="$FQD_SETUP_SYSTEMD_DIR"
elif [[ "$TEST_MODE" == "1" ]]; then
  SYSTEMD_DIR="${ETC_DIR}/systemd"
else
  SYSTEMD_DIR="/etc/systemd/system"
fi

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/setup-linux-reporter.sh --fqd-url URL --token TOKEN [options]

Required:
  --fqd-url URL        Base FQD URL (e.g. https://192.168.2.184)
  --token TOKEN        LOCAL_INGEST_TOKEN configured on the FQD server

Options:
  --ca-cert PATH       Path to self-signed/internal CA cert (copied to /etc/fqd/caddy-root.crt)
  --linux-host NAME    Host label reported to FQD (default: hostname)
  --users u1,u2        Comma-separated Linux users to install hooks for and record in /etc/fqd/agy-users.conf (default: all members of --group, or current user)
  --group NAME         Shared Unix group for /etc/fqd/reporter.env and agy lock dir (default: agents)
  --state-dir DIR      Shared Antigravity lock/state directory (default: /var/lib/fqd/agy)
  --with-claude        Also install Claude Code hooks (~/.claude/settings.json). Omitted by default when Claude is tracked via CPA.
  --seed               Run an initial --seed push after installing hooks
  -h, --help           Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --fqd-url) FQD_URL="${2:?}"; shift 2 ;;
    --token) TOKEN="${2:?}"; shift 2 ;;
    --ca-cert) CA_CERT="${2:?}"; shift 2 ;;
    --linux-host) LINUX_HOST="${2:?}"; shift 2 ;;
    --users) USERS="${2:?}"; shift 2 ;;
    --group) GROUP_NAME="${2:?}"; shift 2 ;;
    --state-dir) AGY_STATE_DIR="${2:?}"; shift 2 ;;
    --with-claude) WITH_CLAUDE=1; shift ;;
    --seed) SEED=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage; exit 1 ;;
  esac
done

if [[ -z "$FQD_URL" || -z "$TOKEN" ]]; then
  echo "Error: --fqd-url and --token are required." >&2
  usage
  exit 1
fi

while [[ "$AGY_STATE_DIR" == */ && "$AGY_STATE_DIR" != "/" ]]; do
  AGY_STATE_DIR="${AGY_STATE_DIR%/}"
done
if [[ "$AGY_STATE_DIR" != /* || "$AGY_STATE_DIR" == "/" ]]; then
  echo "Error: --state-dir must be a non-root absolute path." >&2
  exit 1
fi

if [[ "$TEST_MODE" != "1" && "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Error: please run as root (e.g. sudo bash $0 ...)." >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPORTER_SRC="${SCRIPT_DIR}/linux-quota-reporter.mjs"
if [[ ! -f "$REPORTER_SRC" ]]; then
  echo "Error: $REPORTER_SRC not found." >&2
  exit 1
fi

NODE_BIN="$(command -v node || true)"
if [[ -z "$NODE_BIN" && -x /usr/local/bin/node ]]; then
  NODE_BIN="/usr/local/bin/node"
fi
if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js (>= 20) not found in PATH or /usr/local/bin/node." >&2
  exit 1
fi
RUN_NODE="$NODE_BIN"
if [[ "$TEST_MODE" != "1" && "$NODE_BIN" != "/usr/local/bin/node" ]]; then
  if [[ ! -e /usr/local/bin/node && ! -L /usr/local/bin/node ]]; then
    ln -s "$NODE_BIN" /usr/local/bin/node
    RUN_NODE="/usr/local/bin/node"
  elif [[ -x /usr/local/bin/node ]]; then
    RUN_NODE="/usr/local/bin/node"
  fi
fi
if [[ "$RUN_NODE" == /root/* ]]; then
  echo "Warning: $RUN_NODE is under /root and may not be executable by non-root users." >&2
fi

if [[ "$TEST_MODE" != "1" ]]; then
  if ! getent group "$GROUP_NAME" >/dev/null 2>&1; then
    groupadd "$GROUP_NAME"
  fi
fi

install -d -m 0755 "$ETC_DIR"
install -d -m 0755 "$BIN_DIR"
install -m 0755 "$REPORTER_SRC" "${BIN_DIR}/fqd-quota-reporter.mjs"

# Secret ingest config (readable only by root and $GROUP_NAME)
if [[ "$TEST_MODE" != "1" ]]; then
  install -m 0640 -o root -g "$GROUP_NAME" /dev/null "${ETC_DIR}/reporter.env"
else
  install -m 0640 /dev/null "${ETC_DIR}/reporter.env"
fi
{
  printf 'FQD_URL=%s\n' "${FQD_URL%/}"
  printf 'LOCAL_INGEST_TOKEN=%s\n' "$TOKEN"
  printf 'LINUX_HOST=%s\n' "$LINUX_HOST"
} > "${ETC_DIR}/reporter.env"

# Shared Antigravity lock/state directory and pre-created lock files (idempotent)
if [[ -L "$AGY_STATE_DIR" ]]; then
  echo "Error: $AGY_STATE_DIR must not be a symlink." >&2
  exit 1
fi
install -d -m 0700 "$AGY_STATE_DIR"
if [[ "$TEST_MODE" != "1" ]]; then
  chown "root:$GROUP_NAME" "$AGY_STATE_DIR"
fi
chmod 2770 "$AGY_STATE_DIR"

for lock_name in live-query.lock last-live-query; do
  lock_path="${AGY_STATE_DIR}/${lock_name}"
  if [[ -L "$lock_path" ]]; then
    echo "Error: $lock_path must not be a symlink." >&2
    exit 1
  fi
  if [[ -e "$lock_path" && ! -f "$lock_path" ]]; then
    echo "Error: $lock_path exists and is not a regular file." >&2
    exit 1
  fi
  if [[ ! -e "$lock_path" ]]; then
    install -m 0600 /dev/null "$lock_path"
  fi
  if [[ "$TEST_MODE" != "1" ]]; then
    chown "root:$GROUP_NAME" "$lock_path"
  fi
  chmod 0660 "$lock_path"
done

# Non-secret, world-readable lock config so other tools can locate live-query.lock
# without needing read access to reporter.env.
if [[ "$TEST_MODE" != "1" ]]; then
  install -m 0644 -o root -g root /dev/null "${ETC_DIR}/agy-lock.conf"
else
  install -m 0644 /dev/null "${ETC_DIR}/agy-lock.conf"
fi
printf 'FQD_AGY_STATE_DIR=%s\n' "$AGY_STATE_DIR" > "${ETC_DIR}/agy-lock.conf"
chmod 0644 "${ETC_DIR}/agy-lock.conf"

if [[ -n "$CA_CERT" ]]; then
  if [[ ! -f "$CA_CERT" ]]; then
    echo "Error: --ca-cert file not found: $CA_CERT" >&2
    exit 1
  fi
  install -m 0644 "$CA_CERT" "${ETC_DIR}/caddy-root.crt"
fi

TARGET_USERS=()
if [[ -n "$USERS" ]]; then
  IFS=',' read -r -a TARGET_USERS <<< "$USERS"
elif [[ "$TEST_MODE" != "1" ]]; then
  GROUP_MEM="$(getent group "$GROUP_NAME" | awk -F: '{print $4}')"
  if [[ -n "$GROUP_MEM" ]]; then
    IFS=',' read -r -a TARGET_USERS <<< "$GROUP_MEM"
  elif [[ -n "${SUDO_USER:-}" ]]; then
    TARGET_USERS=("$SUDO_USER")
  fi
fi

# Record pool user list in FQD config (replaces /etc/firstmate/gpro-pool.conf)
if [[ -n "$USERS" || "${#TARGET_USERS[@]}" -gt 0 || ! -e "${ETC_DIR}/agy-users.conf" ]]; then
  if [[ "$TEST_MODE" != "1" ]]; then
    install -m 0644 -o root -g root /dev/null "${ETC_DIR}/agy-users.conf"
  else
    install -m 0644 /dev/null "${ETC_DIR}/agy-users.conf"
  fi
  {
    printf '# FQD Antigravity pool users (one Linux username per line)\n'
    for u in "${TARGET_USERS[@]}"; do
      u="${u#"${u%%[![:space:]]*}"}"
      u="${u%"${u##*[![:space:]]}"}"
      [[ -z "$u" ]] && continue
      printf '%s\n' "$u"
    done
  } > "${ETC_DIR}/agy-users.conf"
  chmod 0644 "${ETC_DIR}/agy-users.conf"
fi

INSTALL_ARGS=(--install --providers antigravity,gemini,codex)
if [[ "$WITH_CLAUDE" -eq 1 ]]; then
  INSTALL_ARGS+=(--with-claude)
fi
if [[ "$SEED" -eq 1 ]]; then
  INSTALL_ARGS+=(--seed)
fi

if [[ "${#TARGET_USERS[@]}" -eq 0 ]]; then
  echo "Warning: no target users resolved (group '$GROUP_NAME' is empty and --users not specified); skipping hook install." >&2
fi

if [[ "$TEST_MODE" != "1" ]]; then
  for u in "${TARGET_USERS[@]}"; do
    [[ -z "$u" ]] && continue
    usermod -aG "$GROUP_NAME" "$u" 2>/dev/null || true
    echo "Installing FQD hooks for user: $u"
    su -l -s /bin/bash "$u" -c "$(printf '%q ' "$RUN_NODE" "${BIN_DIR}/fqd-quota-reporter.mjs" "${INSTALL_ARGS[@]}")"
  done
fi

# Install root-owned on-demand check-once template and SSE listener units
install -d -m 0755 "$SYSTEMD_DIR"
cat > "${SYSTEMD_DIR}/fqd-check-once@.service" <<EOF
[Unit]
Description=FQD one-shot Antigravity recovery check for %i
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
User=%i
Group=${GROUP_NAME}
EnvironmentFile=${ETC_DIR}/agy-lock.conf
EnvironmentFile=${ETC_DIR}/reporter.env
SuccessExitStatus=0 10 11
TimeoutStartSec=240
ExecStart=${RUN_NODE} ${BIN_DIR}/fqd-quota-reporter.mjs --recover-blocked --provider antigravity --recovery-probe
EOF
chmod 0644 "${SYSTEMD_DIR}/fqd-check-once@.service"

cat > "${SYSTEMD_DIR}/fqd-check-once-listener.service" <<EOF
[Unit]
Description=FQD check-once SSE listener
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${ETC_DIR}/agy-lock.conf
EnvironmentFile=${ETC_DIR}/reporter.env
ExecStart=${RUN_NODE} ${BIN_DIR}/fqd-quota-reporter.mjs --listen-check-requests
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "${SYSTEMD_DIR}/fqd-check-once-listener.service"

if [[ "$TEST_MODE" != "1" ]]; then
  if command -v systemctl >/dev/null 2>&1 && [[ -d /run/systemd/system ]]; then
    systemctl daemon-reload
    systemctl enable fqd-check-once-listener.service && systemctl restart fqd-check-once-listener.service
  else
    echo "Note: systemd not active; run 'systemctl daemon-reload && systemctl enable --now fqd-check-once-listener.service' on the host." >&2
  fi
fi

echo "Done. Reporter installed at ${BIN_DIR}/fqd-quota-reporter.mjs with config ${ETC_DIR}/reporter.env, lock config ${ETC_DIR}/agy-lock.conf, and check-once systemd units in ${SYSTEMD_DIR}."
