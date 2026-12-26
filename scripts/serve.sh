#!/bin/sh
# Foreground runner, meant for a tmux session (or a systemd unit) as the service user:
#   tmux new-session -d -s assistant-web -c <this checkout> scripts/serve.sh
# Restarts after a crash; a clean exit (SIGTERM/SIGINT -> graceful shutdown, exit 0) ends the loop.
# The server runs with a minimal explicit environment, not the caller's. Host settings come
# from $AW_SITE_ENV (default ~/.config/assistant-web/site.env, see deploy/site.env.example).
# AW_PREVIEW=1 runs a preview copy on port 3401 with its own data directory.
set -u
APP_DIR=$(cd "$(dirname "$0")/.." && pwd)
SITE_ENV=${AW_SITE_ENV:-$HOME/.config/assistant-web/site.env}
PREVIEW=${AW_PREVIEW:-0}
# shellcheck disable=SC1090
[ -f "$SITE_ENV" ] && . "$SITE_ENV"
GEMINI_ENV=${AW_GEMINI_ENV:-$HOME/.config/assistant-web/gemini.env}
[ -f "$GEMINI_ENV" ] && . "$GEMINI_ENV"
CODEX_ENV=${AW_CODEX_ENV:-$HOME/.config/assistant-web/codex.env}
# shellcheck disable=SC1090
[ -f "$CODEX_ENV" ] && . "$CODEX_ENV"
NODE=${NODE:-$(command -v node)}
DATA=${AW_DATA_DIR:-$HOME/.local/share/assistant-web}
PORT=${AW_PORT:-3400}
if [ "$PREVIEW" = 1 ]; then
  DATA=$DATA-preview
  PORT=3401
  AW_MEMORY_DIR='' AW_MEMORY_AI_BASES='' AW_MEMORY_AI_KEY=''
fi
LOG=$DATA/logs/server.log
mkdir -p "$DATA/logs"
cd "$APP_DIR" || exit 1
echo "MambaBot: logs -> $LOG"
# A start costs memory and CPU. One that keeps dying soon after waits longer each time, so that it
# does not hold down a machine that is short of memory; one that lasted starts again at once.
STEADY=60
# Every AW_* setting the server reads goes along as it is set here, whatever is in it; the lines at
# `env` below only add defaults.
set --
for name in $(grep -ohE 'env\.AW_[A-Z0-9_]+' src/*.js | sort -u); do
  name=${name#env.}
  if eval "[ -n \"\${$name+set}\" ]"; then eval "set -- \"\$@\" \"$name=\$$name\""; fi
done
wait=3
times=0
last=
while :; do
  begun=$(date +%s)
  env -i "$@" HOME="$HOME" USER="$(id -un)" LOGNAME="$(id -un)" SHELL=/bin/bash \
    PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" \
    LANG=C.UTF-8 NODE_ENV=production TZ="${TZ:-UTC}" \
    AW_HOST="${AW_HOST:-127.0.0.1}" AW_PORT="$PORT" AW_DATA_DIR="$DATA" \
    AW_CONFIG_DIR="${AW_CONFIG_DIR:-$HOME/.config/assistant-web}" AW_CLAUDE_CWD="${AW_CLAUDE_CWD:-$HOME/assistant-home}" \
    AW_GEMINI_BIN="${AW_GEMINI_BIN:-}" AW_GEMINI_DIR="${AW_GEMINI_DIR:-$HOME/.config/mambabot-antigravity}" \
    AW_GEMINI_EMAIL="${AW_GEMINI_EMAIL:-}" AW_GEMINI_PLAN="${AW_GEMINI_PLAN:-}" \
    AW_GEMINI_FLAVOR="${AW_GEMINI_FLAVOR:-auto}" AW_GEMINI_AUTH="${AW_GEMINI_AUTH:-auto}" \
    AW_GEMINI_API_KEY="${AW_GEMINI_API_KEY:-}" AW_GEMINI_ACCOUNTS="${AW_GEMINI_ACCOUNTS:-}" \
    GEMINI_API_KEY="${GEMINI_API_KEY:-}" GOOGLE_API_KEY="${GOOGLE_API_KEY:-}" \
    GOOGLE_GENAI_USE_VERTEXAI="${GOOGLE_GENAI_USE_VERTEXAI:-}" \
    GOOGLE_CLOUD_PROJECT="${GOOGLE_CLOUD_PROJECT:-}" GOOGLE_CLOUD_LOCATION="${GOOGLE_CLOUD_LOCATION:-}" \
    AW_CODEX_BIN="${AW_CODEX_BIN:-}" AW_CODEX_HOME="${AW_CODEX_HOME:-$HOME/.config/mambabot-codex}" AW_CODEX_EMAIL="${AW_CODEX_EMAIL:-}" \
    AW_CODEX_ACCOUNTS="${AW_CODEX_ACCOUNTS:-}" AW_CODEX_PROFILES_DIR="${AW_CODEX_PROFILES_DIR:-}" \
    AW_CODEX_PROVIDER="${AW_CODEX_PROVIDER:-}" AW_CODEX_PROVIDER_MODEL="${AW_CODEX_PROVIDER_MODEL:-}" AW_CODEX_PROVIDER_KEY="${AW_CODEX_PROVIDER_KEY:-}" \
    AW_ATTACHMENT_ORIGIN="${AW_ATTACHMENT_ORIGIN:-}" \
    AW_MEMORY_DIR="${AW_MEMORY_DIR:-}" AW_MEMORY_AI_BASES="${AW_MEMORY_AI_BASES:-}" AW_MEMORY_AI_KEY="${AW_MEMORY_AI_KEY:-}" \
    AW_ALLOWED_HOSTS="${AW_ALLOWED_HOSTS:-}" AW_ACCOUNT_LINKS="${AW_ACCOUNT_LINKS:-}" AW_CLAUDE_ACCOUNTS="${AW_CLAUDE_ACCOUNTS:-}" AW_TRUST_PROXY="${AW_TRUST_PROXY:-0}" AW_COOKIE_SECURE="${AW_COOKIE_SECURE:-0}" \
    AW_BROWSER_BIN="${AW_BROWSER_BIN:-}" AW_BROWSER_PROFILE="${AW_BROWSER_PROFILE:-}" AW_BROWSER="${AW_BROWSER:-1}" \
    AW_REMOTE_IMAGES_FAKE_IP="${AW_REMOTE_IMAGES_FAKE_IP:-0}" AW_REMOTE_MAX_MB="${AW_REMOTE_MAX_MB:-20}" \
    AW_DURABLE_RUNS="${AW_DURABLE_RUNS:-1}" \
    AW_MONITOR="${AW_MONITOR:-1}" AW_MONITOR_INTERVAL="${AW_MONITOR_INTERVAL:-120}" \
    AW_MONITOR_EXCLUDE="${AW_MONITOR_EXCLUDE:-}" AW_MONITOR_HOSTS="${AW_MONITOR_HOSTS:-}" \
    AW_PLANNER_URL="${AW_PLANNER_URL:-}" AW_PLANNER_TOKEN_FILE="${AW_PLANNER_TOKEN_FILE:-}" \
    AW_CONV_CACHE_MB="${AW_CONV_CACHE_MB:-}" AW_SNAPSHOT_DAYS="${AW_SNAPSHOT_DAYS:-7}" AW_LAST_EXIT="$last" \
    "$NODE" src/server.js >>"$LOG" 2>&1
  code=$?
  echo "$(date -Is) server exited with code $code" | tee -a "$LOG"
  [ "$code" -eq 0 ] && break
  if [ $(($(date +%s) - begun)) -ge "$STEADY" ]; then wait=3; times=0; fi
  times=$((times + 1))
  last="${code}x$times"
  sleep "$wait"
  wait=$((wait * 2))
  [ "$wait" -gt 60 ] && wait=60
done
