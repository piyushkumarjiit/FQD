#!/usr/bin/env bash
# Setup script for the FQD event-driven Linux quota & usage reporter.
# Installs /usr/local/bin/fqd-quota-reporter.mjs, /etc/fqd/reporter.env (shared
# via group 'agents'), optional Caddy root CA, and detached CLI/IDE hooks for
# Antigravity (agy), Gemini CLI, and Codex CLI (plus Claude Code only when --with-claude is passed).
set -euo pipefail

FQD_URL=""
TOKEN=""
CA_CERT=""
LINUX_HOST="$(hostname -f 2>/dev/null || hostname)"
USERS=""
GROUP_NAME="agents"
WITH_CLAUDE=0
SEED=0

usage() {
  cat <<'EOF'
Usage: sudo bash scripts/setup-linux-reporter.sh --fqd-url URL --token TOKEN [options]

Required:
  --fqd-url URL        Base FQD URL (e.g. https://192.168.2.184)
  --token TOKEN        LOCAL_INGEST_TOKEN configured on the FQD server

Options:
  --ca-cert PATH       Path to self-signed/internal CA cert (copied to /etc/fqd/caddy-root.crt)
  --linux-host NAME    Host label reported to FQD (default: hostname)
  --users u1,u2        Comma-separated Linux users to install hooks for (default: all members of --group, or current user)
  --group NAME         Shared Unix group for /etc/fqd/reporter.env (default: agents)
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

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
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
if [[ "$NODE_BIN" != "/usr/local/bin/node" ]]; then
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

if ! getent group "$GROUP_NAME" >/dev/null 2>&1; then
  groupadd "$GROUP_NAME"
fi

install -d -m 0755 /etc/fqd
install -m 0755 "$REPORTER_SRC" /usr/local/bin/fqd-quota-reporter.mjs

install -m 0640 -o root -g "$GROUP_NAME" /dev/null /etc/fqd/reporter.env
{
  printf 'FQD_URL=%s\n' "${FQD_URL%/}"
  printf 'LOCAL_INGEST_TOKEN=%s\n' "$TOKEN"
  printf 'LINUX_HOST=%s\n' "$LINUX_HOST"
} > /etc/fqd/reporter.env

if [[ -n "$CA_CERT" ]]; then
  if [[ ! -f "$CA_CERT" ]]; then
    echo "Error: --ca-cert file not found: $CA_CERT" >&2
    exit 1
  fi
  install -m 0644 "$CA_CERT" /etc/fqd/caddy-root.crt
fi

TARGET_USERS=()
if [[ -n "$USERS" ]]; then
  IFS=',' read -r -a TARGET_USERS <<< "$USERS"
else
  GROUP_MEM="$(getent group "$GROUP_NAME" | awk -F: '{print $4}')"
  if [[ -n "$GROUP_MEM" ]]; then
    IFS=',' read -r -a TARGET_USERS <<< "$GROUP_MEM"
  elif [[ -n "${SUDO_USER:-}" ]]; then
    TARGET_USERS=("$SUDO_USER")
  fi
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

for u in "${TARGET_USERS[@]}"; do
  [[ -z "$u" ]] && continue
  usermod -aG "$GROUP_NAME" "$u" 2>/dev/null || true
  echo "Installing FQD hooks for user: $u"
  su -l -s /bin/bash "$u" -c "$(printf '%q ' "$RUN_NODE" /usr/local/bin/fqd-quota-reporter.mjs "${INSTALL_ARGS[@]}")"
done

echo "Done. Reporter installed at /usr/local/bin/fqd-quota-reporter.mjs with config /etc/fqd/reporter.env."
