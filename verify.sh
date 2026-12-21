#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
npm ls --all >/dev/null
npm test
npm run package
