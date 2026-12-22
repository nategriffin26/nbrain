#!/bin/bash
# The topics page (src/library/topics-page.ts) on 127.0.0.1:$TOPICS_PAGE_PORT.
set -euo pipefail
export PATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export BRAIN_HOME="${BRAIN_HOME:-$HOME/.brain}"
set -a; source "$BRAIN_HOME/env"; set +a
cd "$ROOT"
exec ./node_modules/.bin/tsx src/library/topics-page.ts
