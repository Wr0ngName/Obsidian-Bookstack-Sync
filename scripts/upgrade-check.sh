#!/bin/sh
# Upgrade check: the previous release (its own engine) builds a realistic synced vault against the
# test BookStack; this version then syncs that vault with that sync data and must change nothing
# (test/integration/upgrade.test.ts). Run where the integration tests run (BOOKSTACK_URL set).
# usage: sh scripts/upgrade-check.sh [previous-tag]   (default: the latest X.Y.Z tag before HEAD)
set -e
PREV=${1:-$(git describe --tags --abbrev=0 --match '[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' HEAD)}
WORK=$(mktemp -d)
FIX="$WORK/fixture"
trap 'rm -rf "$WORK"' EXIT
echo "upgrade check: from $PREV"
# the previous release's files only (git archive: the repository itself is not touched)
mkdir "$WORK/prev"
git archive "$PREV" | tar -x -C "$WORK/prev"
cp test/upgrade/make-fixture.test.ts "$WORK/prev/test/integration/"
(cd "$WORK/prev" && npm ci --no-audit --no-fund >/dev/null 2>&1 && UPGRADE_FIXTURE="$FIX" npx vitest run --project integration test/integration/make-fixture.test.ts)
UPGRADE_FIXTURE="$FIX" npx vitest run --project integration test/integration/upgrade.test.ts
