#!/bin/bash
# Removes what old deploys left behind, keeping the newest ones: deploy.sh runs it after a switch
# that passed its health check.
#   bash scripts/prune-deploys.sh <backups dir> <live dir> <how many to keep, at least 1>
# Only names deploy.sh itself makes are touched (deploy-<timestamp>, <live dir>.prev-<timestamp>);
# backups made by hand stay. Newest by when they were made: names carry the caller's time zone.
set -euo pipefail
BACKUPS=${1:?backups dir}
LIVE_DIR=${2:?live dir}
KEEP=${3:?how many to keep}
case $KEEP in ''|*[!0-9]*|0) echo "保留数量要是 1 以上的整数：$KEEP" >&2; exit 2 ;; esac
# find goes back to where it was started from, and a release may be started where this user cannot be.
{ [ -r . ] && [ -x . ]; } || cd /
STAMP='[0-9]{8}T[0-9]{6}'

older() { # <dir> <name prefix>: matching directories beyond the newest KEEP
  [ -d "$1" ] || return 0
  find "$1" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %f\n' | sort -rn | cut -d' ' -f2- \
    | { grep -E "^$2$STAMP\$" || true; } | tail -n +"$((KEEP + 1))"
}

older "$BACKUPS" 'deploy-' | while read -r name; do
  rm -rf -- "${BACKUPS:?}/$name"
  echo "已清理旧备份 $name"
done
PARENT=$(dirname "$LIVE_DIR")
# The live directory's own name is matched as it is, not as a pattern.
PREFIX="$(basename "$LIVE_DIR" | sed 's/[][\.*^$+?(){}|]/\\&/g')\\.prev-"
older "$PARENT" "$PREFIX" | while read -r name; do
  rm -rf -- "${PARENT:?}/$name"
  echo "已清理旧版本代码 $name"
done
