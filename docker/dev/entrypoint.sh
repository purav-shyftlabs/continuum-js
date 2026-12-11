#!/bin/sh
# Puts the selected node (NODE_VERSION) first on PATH for every command.
export PATH="/opt/node${NODE_VERSION}/bin:$PATH"

# The node_modules volume is shared by Node 22 and 24, and `pnpm install` does not rebuild native
# addons that are already installed. Rebuild better-sqlite3 when it was built for another Node ABI.
for pkg in /repo/node_modules/.pnpm/better-sqlite3@*/node_modules/better-sqlite3; do
  [ -d "$pkg" ] || continue
  if ! node -e 'new (require(process.argv[1]))(":memory:").close()' "$pkg" 2>/dev/null; then
    echo "entrypoint: rebuilding better-sqlite3 for node $(node -v)" >&2
    (cd /repo && pnpm rebuild -r better-sqlite3 >&2) || echo "entrypoint: better-sqlite3 rebuild failed" >&2
  fi
done

exec "$@"
