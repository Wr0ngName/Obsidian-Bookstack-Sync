# Contributing to BookStack Sync

Development happens on GitLab: <https://dev.web.wr0ng.name/wrongname/obsidian-bookstack-sync> (issues, merge requests, release candidates). The GitHub repository only receives the stable releases (`main` at the released version, the version tag and the release files), which is what Obsidian's community plugin directory installs.

## Building

Requires Node 22 (or just Docker).

```sh
npm ci
npm run build        # typecheck + bundle main.js
npm run lint
npm test             # unit tests
```

## Tests

Integration tests run against a disposable BookStack in Docker — **never** against a real instance:

```sh
docker compose -f docker/docker-compose.yml up -d --wait
docker cp docker/bootstrap-token.php bsync-test-bookstack-1:/tmp/bt.php
docker exec bsync-test-bookstack-1 php /app/www/artisan tinker /tmp/bt.php
BOOKSTACK_URL=http://localhost:6875 npm run test:integration
```

On a Linux Docker host, `sh scripts/integration.sh` does all of the above (this is what CI runs). The suites share one BookStack: run them one at a time.

End-to-end tests run the plugin in a **real, throw-away Obsidian** (downloaded by [wdio-obsidian-service](https://github.com/jesse-r-s-hines/wdio-obsidian-service)) with a virtual display, against the same throw-away BookStack — everything inside Docker:

```sh
sh scripts/integration.sh e2e      # tests in test/e2e/specs (also run in CI)
```

They drive Obsidian the way a user does (its own rename, move and delete, the dialogs, the status bar, the settings) and check what BookStack really ends up with — judged by Obsidian itself where it matters (its own link resolution and tag parser). Every spec runs twice: in desktop Obsidian, then in Obsidian's mobile mode on a phone-sized screen. `README_SHOTS=1` additionally runs `readme-shots.e2e.ts`, which refreshes the screenshots in `docs/screenshots/`.

## Layout

- `src/core/` — headless sync engine, BookStack API client, state store, Markdown/links/tags/diff helpers (no Obsidian dependency)
- `src/obsidian/`, `src/main.ts` — Obsidian adapters, settings tab, dialogs, plugin lifecycle
- `test/unit`, `test/integration` — vitest suites; `test/support/obsidian-mock.ts` lets the real plugin class run headless
- `test/e2e` — WebdriverIO specs in a real Obsidian

## Releasing

```sh
# release candidate (test build) from any pushed commit
git tag 1.1.0-rc.1 && git push origin 1.1.0-rc.1

# stable: bump package.json, manifest.json and versions.json in an MR, merge it, then
git tag -a 1.1.0 -m "BookStack Sync 1.1.0" origin/main && git push origin 1.1.0
```

Each tag pipeline runs the tests, builds, uploads `main.js`, `manifest.json`, `styles.css` and the zip to the package registry and creates the GitLab release. A stable tag is also published as a GitHub release (`release:github`): the job fast-forwards GitHub's `main` to the released commit (never forced), pushes the stable tag, then creates the release with the files. RC tags and branches never go to GitHub. It needs the CI/CD variables `GITHUB_REPO` (`owner/name`) and `GITHUB_TOKEN` (protected + masked, fine-grained token with *Contents: read and write*; version tags `*.*.*` are protected tags so the job sees them). A release candidate ships its version only in the packaged `manifest.json`; the repository manifest changes on stable releases only.

Cleanup: an RC deletes every older RC; a stable release deletes all RCs and keeps the last 3 stable releases and packages on GitLab. Tags are never deleted.

## Useful docs

- BookStack API: https://demo.bookstackapp.com/api/docs
- Obsidian plugin API: https://docs.obsidian.md/Reference/TypeScript+API
