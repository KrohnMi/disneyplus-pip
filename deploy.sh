#!/usr/bin/env bash
#
# Publishes the userscripts to
#   https://tampermonkey.mkrohn.dev/userscript/<name>.user.js
# Tampermonkey checks the .meta.js for new versions (@updateURL in the
# script header) and fetches them through the .user.js (@downloadURL).
#
# What goes out is the COMMITTED state (git HEAD), never the working copy —
# otherwise half-finished changes would ship along.
#
# Tampermonkey only updates when @version goes UP. An equal version is
# skipped, a LOWER one aborts: that would be a rollback no browser picks up.
#
# Usage:
#   ./deploy.sh                       # every script
#   ./deploy.sh disneyplus-pip        # just one
#   ./deploy.sh --dry-run [name]      # check only, upload nothing
#
# Env:
#   USERSCRIPT_SSH   SSH target (default: vps from ~/.ssh/config)

set -euo pipefail
cd "$(dirname "$0")"

# Published name:source. Deliberately no associative arrays — macOS ships
# Bash 3.2, which does not have them.
SCRIPTS="
disneyplus-pip:disneyplus-pip.user.js
"
known_names() { printf '%s\n' $SCRIPTS | cut -d: -f1 | tr '\n' ' '; }

SSH_TARGET="${USERSCRIPT_SSH:-vps}"
HOST="tampermonkey.mkrohn.dev"
# Shared folder for static sites in the Caddy stack on the VPS.
REMOTE_DIR="/opt/www/tampermonkey/userscript"
PUBLIC_URL="https://$HOST/userscript"

DRY_RUN=0
ONLY=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) DRY_RUN=1 ;;
    *) ONLY="$arg" ;;
  esac
done
if [ -n "$ONLY" ] && ! printf '%s\n' $SCRIPTS | grep -q "^$ONLY:"; then
  echo "✗ Unknown script: $ONLY (known: $(known_names))" >&2
  exit 1
fi

# Fetch by IP to bypass the system DNS cache: a Mac holds on to a "does not
# exist" answer for up to an hour after the first failed lookup.
IP="$(dig +short "$HOST" A @1.1.1.1 | tail -1)"
[ -n "$IP" ] || { echo "✗ $HOST does not resolve" >&2; exit 1; }
fetch() { curl -fsS --max-time 15 --resolve "$HOST:443:$IP" "$1"; }

version_of() { grep -m1 '@version' "$1" | awk '{print $3}'; }

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

publish() {
  local name="$1" src="$2"
  git show "HEAD:$src" > "$TMP/$name.user.js"
  # Only the header up to ==/UserScript== — enough for the update check,
  # without Tampermonkey pulling the whole file every time.
  sed -n '1,/==\/UserScript==/p' "$TMP/$name.user.js" > "$TMP/$name.meta.js"

  if ! grep -q "@downloadURL  $PUBLIC_URL/$name.user.js" "$TMP/$name.meta.js"; then
    echo "✗ $name: @downloadURL in the header does not point at $PUBLIC_URL/$name.user.js" >&2
    return 1
  fi

  local new old higher
  new="$(version_of "$TMP/$name.meta.js")"
  [ -n "$new" ] || { echo "✗ $name: no @version in the header" >&2; return 1; }
  if ! git diff --quiet -- "$src"; then
    echo "⚠ $name: $src has uncommitted changes — shipping HEAD ($new)."
  fi

  old="$(fetch "$PUBLIC_URL/$name.meta.js" 2>/dev/null | grep -m1 '@version' | awk '{print $3}' || true)"
  if [ -n "$old" ]; then
    if [ "$old" = "$new" ]; then
      echo "· $name: $new is already live — skipped."
      return 0
    fi
    higher="$(printf '%s\n%s\n' "$old" "$new" | sort -V | tail -1)"
    if [ "$higher" != "$new" ]; then
      echo "✗ $name: $new is lower than the live $old." >&2
      return 1
    fi
    echo "▸ $name: $old → $new"
  else
    echo "▸ $name: first release $new"
  fi

  node --check "$TMP/$name.user.js"
  # No `[ -f … ] && node …`: under `set -e` the failing test would abort the
  # whole run for a script that simply has no checker.
  if [ -f "check-$name.js" ]; then
    node "check-$name.js"
  fi

  if [ "$DRY_RUN" = 1 ]; then
    echo "  Dry run — nothing uploaded."
    return 0
  fi

  ssh "$SSH_TARGET" "mkdir -p '$REMOTE_DIR'"
  scp -q "$TMP/$name.user.js" "$TMP/$name.meta.js" "$SSH_TARGET:$REMOTE_DIR/"

  local served
  served="$(fetch "$PUBLIC_URL/$name.meta.js" | grep -m1 '@version' | awk '{print $3}')"
  if [ "$served" != "$new" ]; then
    echo "✗ $name: uploaded, but $served is being served instead of $new" >&2
    return 1
  fi
  echo "✓ $name $new is live: $PUBLIC_URL/$name.user.js"
}

rc=0
for entry in $SCRIPTS; do
  name="${entry%%:*}"
  src="${entry#*:}"
  [ -n "$ONLY" ] && [ "$name" != "$ONLY" ] && continue
  publish "$name" "$src" || rc=1
done
exit $rc
