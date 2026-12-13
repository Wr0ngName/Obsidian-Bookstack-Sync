#!/bin/sh
# Run the integration suite against a throw-away BookStack (plain docker, no compose).
#
#   sh scripts/integration.sh            # from the repo root, on a Linux docker host
#   sh scripts/integration.sh e2e        # same BookStack, tests in a real Obsidian (test/e2e)
#
# Containers/network are suffixed with $CI_JOB_ID so concurrent jobs on a shared
# shell runner never collide, and are always removed on exit.
set -eu

ID="${CI_JOB_ID:-local$$}"
NET="bsync-net-$ID"
DB="bsync-db-$ID"
BS="bsync-bs-$ID"
# the test containers are named too: a job killed midway must not leave them running
RUN="bsync-run-$ID"
UP="bsync-up-$ID"
BOOKSTACK_IMAGE="${BOOKSTACK_IMAGE:-lscr.io/linuxserver/bookstack:v26.09.3-ls302}"
MARIADB_IMAGE="${MARIADB_IMAGE:-mariadb:11.8}"
NODE_IMAGE="${NODE_IMAGE:-node:22-bookworm-slim}"
E2E_IMAGE="${E2E_IMAGE:-node:22-bookworm}"

cleanup() {
	status=$?
	if [ "$status" -ne 0 ]; then
		echo "=== BookStack logs (last 80 lines) ==="
		docker logs --tail 80 "$BS" 2>&1 || true
	fi
	docker rm -f "$RUN" "$UP" "$BS" "$DB" >/dev/null 2>&1 || true
	docker network rm "$NET" >/dev/null 2>&1 || true
	exit "$status"
}
trap cleanup EXIT INT TERM

docker network create "$NET" >/dev/null

docker run -d --name "$DB" --network "$NET" --network-alias db \
	--tmpfs /var/lib/mysql \
	-e MARIADB_ROOT_PASSWORD=rootpw -e MARIADB_DATABASE=bookstack \
	-e MARIADB_USER=bookstack -e MARIADB_PASSWORD=bookstackpw \
	"$MARIADB_IMAGE" >/dev/null

docker run -d --name "$BS" --network "$NET" --network-alias bookstack \
	-e PUID=1000 -e PGID=1000 -e TZ=Etc/UTC \
	-e APP_URL=http://bookstack \
	-e APP_KEY=base64:3qjlIoUX4Tw6fUQgZcxMbz6xc+7f3Fs5dXyUeOq3p7c= \
	-e DB_HOST=db -e DB_PORT=3306 -e DB_USERNAME=bookstack -e DB_PASSWORD=bookstackpw -e DB_DATABASE=bookstack \
	-e API_REQUESTS_PER_MIN=100000 -e BCRYPT_ROUNDS=4 \
	"$BOOKSTACK_IMAGE" >/dev/null

echo "Waiting for BookStack..."
i=0
until docker exec "$BS" curl -fsS -o /dev/null http://localhost/login 2>/dev/null; do
	i=$((i + 1))
	if [ "$i" -gt 90 ]; then
		echo "BookStack did not become ready in time" >&2
		exit 1
	fi
	sleep 2
done

docker cp docker/bootstrap-token.php "$BS":/tmp/bootstrap-token.php
i=0
until docker exec "$BS" php /app/www/artisan tinker /tmp/bootstrap-token.php 2>/dev/null | grep -q TOKEN_READY; do
	i=$((i + 1))
	if [ "$i" -gt 30 ]; then
		echo "Could not create the API token" >&2
		exit 1
	fi
	sleep 2
done
# non-admin users (Editor, read-only Viewer, restricted roles) for the permission tests
docker cp docker/bootstrap-roles.php "$BS":/tmp/bootstrap-roles.php
docker exec "$BS" php /app/www/artisan tinker /tmp/bootstrap-roles.php | grep -q ROLES_READY
echo "BookStack ready, API tokens created."

if [ "${1:-}" = "e2e" ]; then
	# The plugin in a REAL, throw-away Obsidian (downloaded by wdio-obsidian-service) with a
	# virtual display, against this BookStack. Nothing runs on the host's desktop.
	# Obsidian downloads are kept in a docker volume between runs.
	docker run --rm --name "$RUN" --network "$NET" --shm-size=1g \
		-e OBSIDIAN_CACHE=/cache -v bsync-obsidian-cache:/cache \
		-e HOST_UID="$(id -u)" -e HOST_GID="$(id -g)" \
		-v "$PWD:/app" -w /app \
		"$E2E_IMAGE" \
		sh -c '
			set -e
			trap "chown -R \$HOST_UID:\$HOST_GID /app" EXIT  # no root-owned files left in the checkout
			apt-get update -qq >/dev/null
			apt-get install -y -qq --no-install-recommends xvfb xauth libnss3 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 libasound2 libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 libxss1 libxtst6 libsecret-1-0 libnotify4 >/dev/null
			npm ci --no-audit --no-fund >/dev/null && npm run typecheck
			# the plugin built with a source map and instrumented: what it runs inside Obsidian is
			# counted (coverage/e2e, merged by the coverage job); release builds are never instrumented
			COVERAGE=1 node esbuild.config.mjs production && node scripts/instrument-coverage.mjs
			cd test/e2e && npm install --no-audit --no-fund >/dev/null
			COVERAGE_DIR=/app/coverage/e2e xvfb-run -a npx wdio run ./wdio.conf.mts
		'
	exit 0
fi

# Run as the invoking user so no root-owned files are left in the checkout.
docker run --rm --name "$RUN" --network "$NET" \
	-u "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
	-e BOOKSTACK_URL=http://bookstack \
	-v "$PWD:/app" -w /app \
	"$NODE_IMAGE" \
	sh -c "npm ci --no-audit --no-fund && npx vitest run --project integration --coverage --coverage.reportsDirectory=coverage/integration --reporter=default --reporter=junit --outputFile.junit=junit-integration.xml"

# Upgrade check: the previous release (its own engine) syncs a realistic vault, then this version
# syncs it with that sync data and must change nothing (test/integration/upgrade.test.ts).
PREV=$(git describe --tags --abbrev=0 --match '[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' HEAD 2>/dev/null || true)
if [ -n "$PREV" ]; then
	echo "Upgrade check from $PREV"
	rm -rf .upgrade && mkdir -p .upgrade/prev
	git archive "$PREV" | tar -x -C .upgrade/prev
	cp test/upgrade/make-fixture.test.ts .upgrade/prev/test/integration/
	docker run --rm --name "$UP" --network "$NET" \
		-u "$(id -u):$(id -g)" -e HOME=/tmp -e npm_config_cache=/tmp/.npm \
		-e BOOKSTACK_URL=http://bookstack -e UPGRADE_FIXTURE=/app/.upgrade/fixture \
		-v "$PWD:/app" -w /app \
		"$NODE_IMAGE" \
		sh -c "cd .upgrade/prev && npm ci --no-audit --no-fund >/dev/null && npx vitest run --project integration test/integration/make-fixture.test.ts && cd /app && npx vitest run --project integration test/integration/upgrade.test.ts"
	rm -rf .upgrade
else
	echo "Upgrade check skipped: no earlier release tag"
fi
