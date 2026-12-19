#!/bin/bash
# Cloud-session setup: install the Bun pinned in .bun-version, then the workspace.
# Runs at every session start; both steps skip when already done.
set -euo pipefail

if [ "${CLAUDE_CODE_REMOTE:-}" != "true" ]; then
  exit 0
fi

cd "${CLAUDE_PROJECT_DIR:-.}"

want="$(tr -d '[:space:]' < .bun-version)"
have="$(bun --version 2>/dev/null || echo none)"
if [ "$have" != "$want" ]; then
  echo "session-start: Bun $have -> $want"
  curl -fsSL https://bun.sh/install | bash -s "bun-v${want}"
fi
export BUN_INSTALL="${BUN_INSTALL:-$HOME/.bun}"
export PATH="$BUN_INSTALL/bin:$PATH"
# Make the pinned Bun win over any older bun already on PATH for the whole session.
if [ -n "${CLAUDE_ENV_FILE:-}" ]; then
  echo "export BUN_INSTALL=\"$BUN_INSTALL\"" >> "$CLAUDE_ENV_FILE"
  echo "export PATH=\"$BUN_INSTALL/bin:\$PATH\"" >> "$CLAUDE_ENV_FILE"
fi
[ "$(bun --version)" = "$want" ] || { echo "session-start: Bun $(bun --version), wanted $want" >&2; exit 1; }

# Reinstall only when something that decides the install changed.
hashes=node_modules/.session-start.sha256
inputs=(.bun-version .claude/hooks/session-start.sh package.json bun.lock)
while IFS= read -r f; do inputs+=("$f"); done < <(ls packages/*/package.json examples/*/package.json site/package.json 2>/dev/null)
if ! sha256sum --check --status "$hashes" 2>/dev/null; then
  rm -f "$hashes"
  bun install --frozen-lockfile
  sha256sum "${inputs[@]}" > "$hashes" || rm -f "$hashes"
fi
