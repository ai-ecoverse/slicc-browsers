#!/usr/bin/env bash
set -u

log() { printf '.bb-env-setup.sh: %s\n' "$*" >&2; }

[ -n "${CI:-}" ] && exit 0
[ -f package-lock.json ] || exit 0
command -v npm >/dev/null 2>&1 || { log "npm not found, skipping install"; exit 0; }

out="$(mktemp -t bb-env-setup.XXXXXX 2>/dev/null || mktemp 2>/dev/null)" || out=
trap '[ -z "$out" ] || rm -f "$out"' EXIT

run() {
  if "$@" >"${out:-/dev/null}" 2>&1; then return 0; fi
  log "'$*' failed:"
  [ -z "$out" ] || tail -n 20 "$out" >&2
  return 1
}

source_for_clone() {
  local here common candidate
  here="$(pwd -P)"
  common="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  {
    dirname "$common"
    git worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p'
  } | while IFS= read -r candidate; do
    candidate="$(cd "$candidate" 2>/dev/null && pwd -P)" || continue
    [ "$candidate" != "$here" ] || continue
    [ -f "$candidate/node_modules/.package-lock.json" ] || continue
    cmp -s package-lock.json "$candidate/package-lock.json" || continue
    [ "$(stat -f %d .)" = "$(stat -f %d "$candidate/node_modules")" ] || continue
    printf '%s\n' "$candidate"
    break
  done | grep .
}

can_clone() {
  [ "$(uname -s)" = Darwin ] || return 1
  [ ! -e node_modules ] || return 1
  dev="$(df -P . | awk 'NR==2 {print $1}')"
  mount | awk -v d="$dev on " 'index($0, d) == 1 && / \(apfs[,)]/ {f = 1} END {exit !f}' || return 1
  src="$(source_for_clone)"
}

if can_clone; then
  if cp -c -R "$src/node_modules" node_modules 2>"${out:-/dev/null}"; then
    if run npm install --prefer-offline --no-audit --no-fund; then
      log "cloned node_modules from $src"
    else
      log "kept node_modules cloned from $src; run 'npm install' by hand"
    fi
    git diff --quiet -- package-lock.json || git checkout -q -- package-lock.json
    exit 0
  fi
  log "cloning $src/node_modules failed, running npm ci: $(head -n 1 "${out:-/dev/null}")"
  rm -rf node_modules
fi

run npm ci --no-audit --no-fund || log "npm ci failed; run it by hand"
exit 0
