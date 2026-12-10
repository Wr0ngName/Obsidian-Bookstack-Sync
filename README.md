# Obsidian ⇄ BookStack Sync

Obsidian plugin that keeps notes in your vault in sync with a [BookStack](https://www.bookstackapp.com/) instance — one way or both ways.

> **Development happens on GitLab:** <https://dev.web.wr0ng.name/wrongname/obsidian-bookstack-sync> (issues, merge requests, release candidates).
> The GitHub repository only receives the stable releases (`main` at the released version, the version tag and the release files), which is what Obsidian's community plugin directory installs.

## How the vault maps to BookStack

By default the shelves are top-level folders of the vault. With the **Sync folder** setting they can live in a sub-folder instead (e.g. `BookStack/`), so a BookStack mirror can sit inside a larger vault: nothing outside that folder is ever synced, renamed, moved or deleted.

Each **synced folder** (directly inside the sync folder) is a BookStack **shelf** with the same name:

```
<Shelf>/                          → shelf
<Shelf>/<Book>/                   → book (on that shelf)
<Shelf>/<Book>/<Page>.md          → page directly in the book
<Shelf>/<Book>/<Chapter>/         → chapter
<Shelf>/<Book>/<Chapter>/<Page>.md→ page in the chapter
```

- Only Markdown notes become pages. Folders that contain no note (e.g. an `_attachments` folder full of images) never become books or chapters, so attachments can live anywhere — inside the synced folders or not.
- **Images and attachments** referenced by a note are uploaded with it: embedded images (`![[photo.png]]`, `![alt](img/photo.png)`) go to the page's image gallery and appear inline in BookStack; other linked files (`[[manual.pdf]]`, `[text](docs/spec.docx)`) become page attachments. Links are resolved like Obsidian does. When pulling, those BookStack URLs are turned back into your original links, so notes do not change.
- Images and attachments added **in BookStack** are downloaded into your vault when pulling — into the folder set in Obsidian's *Default location for new attachments* — and linked by their full vault path (`![[_attachments/photo.png]]`, `[[_attachments/manual.pdf]]`), which is unambiguous; Obsidian updates such links when you move the file. Once synced, an embed stays tied to the exact file it was synced with: adding a same-named file elsewhere in the vault never changes what is uploaded. Editing such an image locally replaces it in BookStack in place; removing it from a note never deletes it from BookStack (other pages may use it). An image used by several pages is downloaded once. Files above the *download limit* (default 20 MB, 0 = never download), draw.io diagrams and images hosted elsewhere stay links. Attachments in BookStack's sidebar that the page text does not link to are not downloaded. A changed file is re-uploaded in place (same URL); a file no longer referenced is removed from BookStack.
- Notes placed directly in a shelf folder, or below chapter level, cannot exist in BookStack: they are skipped and listed as warnings in the sync report.
- *Ignored files and folders* (setting, default `*.excalidraw.md`) are never synced.
- **Properties and tags**: a note's properties (the YAML block at the top) never go to BookStack, except its `tags` property, which holds the page's BookStack tags. Inline `#hashtags` in the text are page tags too (and are not repeated in the property). A BookStack tag Obsidian cannot spell (spaces, dots, a value: `status` = `in progress`) is written as a valid Obsidian tag (`status/in_progress`), and its exact BookStack form is remembered, so it goes back unchanged; tags typed in Obsidian reach BookStack as typed (`a/b` = tag `a` with value `b`). Pulling a page only touches the `tags` property; editing other properties (aliases, cssclasses…) sends nothing. Notes synced by earlier versions may end with a `Tags: #a #b` line: they keep working exactly as they are (pulled tags are written back on that line), and nothing converts them by itself. *Settings → Advanced → Move old "Tags:" lines into properties* does it when you want: it shows how many notes it concerns and asks first; only the tags move, BookStack is not modified.
- **Upgrading changes nothing by itself**: no note is rewritten and no BookStack page is re-sent because of a new version. New behaviours (links converted, properties left out of BookStack) apply to a note the next time it is edited.
- **Links between notes** become real BookStack links: `[[Note]]`, `[[Note|label]]`, `[[folder/Note]]` and `[label](Note.md)` point to the page through BookStack's permanent link (`/link/<id>`), which survives renames and moves on both sides; `[[Note#Heading]]` and `[[#Heading]]` point to the heading (BookStack's own anchor); a whole-note embed `![[Note]]` becomes a BookStack page include (`{{@id}}`, shown inline). BookStack cannot include a section or a block, so `![[Note#Heading]]` and `[[Note#^block]]` link to the heading / page. A link to a note that is not synced (outside the sync folder, not created yet, deleted) is left exactly as written, `[[Note]]`, and becomes a real link as soon as that note syncs. Links written in BookStack's editor to synced pages (permanent links, `/books/…/page/…` URLs, includes) become links in your notes the way you write links in Obsidian (*Files and links → Use [[Wikilinks]]* and *New link format*); links already in a note are never rewritten. Everything comes back exactly as written; links inside code are never touched.
- **A link never makes anything sync**: a note in a shelf folder that is not selected, an ignored note, or a note outside the sync folder is never created in BookStack because a synced note links to it, and nothing from a BookStack shelf that is not selected comes into the vault because a page links to it — such links simply stay as written. The other way round, deselecting a shelf does not break links to its pages in BookStack: they keep pointing to those pages as long as they exist.
- Names that are invalid as file names (`\ / : * ? " < > |`) are replaced by `_` locally; the BookStack name is kept unchanged. Duplicate names get a ` (2)` suffix locally.

## Installation / update

Requires **Obsidian 1.13** or later (desktop and mobile).

**From Obsidian** (once listed in the community plugins directory): *Settings → Community plugins → Browse*, search for **BookStack Sync**, install and enable it. Updates come through Obsidian like any community plugin.

**Manually**: download a release — stable versions from the GitHub repository's releases or the project's [GitLab releases](https://dev.web.wr0ng.name/wrongname/obsidian-bookstack-sync/-/releases), which also carry release candidates (`X.Y.Z-rc.N`, test builds — only the latest is kept).

1. Download `bookstack-sync-<version>.zip` (or `main.js`, `manifest.json` and `styles.css`).
2. Close Obsidian (or disable the plugin), extract the zip into `<vault>/.obsidian/plugins/`.
   It contains a `bookstack-sync/` folder with `main.js`, `manifest.json` and `styles.css`; your settings
   (`data.json`) and sync state (`bookstack-sync.json`) in that folder are kept.
3. Start Obsidian, enable **BookStack Sync** in *Settings → Community plugins* (first install), and run **Sync now**.

## Network use and privacy

- The plugin connects **only to the BookStack server you configure**, using the API token you provide, to read and write the shelves you select (pages, chapters, books, images, attachments, permissions).
- No telemetry, no analytics, no third-party services, no account other than your own BookStack.
- The API token **secret** is kept in Obsidian's secret storage (*Settings → Keychain*), on each device and outside the vault: it is not in the plugin's `data.json`, so it does not travel with the vault (Obsidian Sync, git, backups). Each device needs it entered once. Obsidian encrypts it with the system's keychain where there is one, and shows "Secrets are not encrypted" next to it where there is none. The token ID and the secret's name are in `data.json`. The token is never logged.
- Earlier versions kept the secret in plain text in `data.json`. On update, each device moves it into its secret storage (named `bookstack-sync-token`) and removes it from `data.json`, with a notice. A device that receives the cleaned `data.json` before having its own copy says so and asks for the secret once (it does not sync until then).
- It lists the vault's files (Obsidian's file index) to find the sync folder and its notes, and to resolve the images and files your notes link to. File names and contents never leave your machine except what is synced to your own BookStack.
- In the vault it only writes inside the sync folder, plus downloaded images/attachments into Obsidian's attachment folder; outside the sync folder it only reads the files your synced notes embed or link (to upload them).

## Setup

1. In BookStack, create an API token (*your profile → API Tokens*). The user needs the **Access system API** role permission, and should be able to view/edit the content you want to sync. Admin permissions are **not** required.
2. In the plugin settings, enter the BookStack URL (without `/api`) and the token ID, choose or create the token secret in Obsidian's secret storage (**API token secret → Change**), then click **Test connection**.
3. Pick the **direction**: *Pull* (BookStack → Obsidian), *Push* (Obsidian → BookStack) or *Both*.
4. Pick the **mode**: *Manual* (status bar click / “Sync now” command) or *Live* (after edits, plus a periodic check of BookStack).
5. Toggle the **shelves** (top-level folders) to sync. Nothing outside them is ever touched.

## BookStack permissions of the token's user

The plugin acts as the user who owns the API token, with exactly that user's BookStack permissions. Admin rights are **not** needed. What each action requires in BookStack:

| Action in Obsidian | BookStack permission needed |
|---|---|
| any sync | the role's **Access system API** permission, and view permission on what is synced |
| edit or rename a note/folder | edit on that page/chapter/book/shelf |
| new note / folder | create pages (chapters, books…) in the parent; a new book also needs **edit on its shelf** (to be placed on it) |
| delete (or move out of the synced shelves) | delete on the item |
| move a note into another book/chapter | edit **and delete** on the note, and create in the destination |

When BookStack refuses an action, the sync goes on with everything else and nothing is lost:

- a refused edit, rename, move or new item stays exactly as it is locally (unsynced); a refused **deletion** brings the item back from BookStack;
- a new book that cannot be placed on its shelf is removed again from BookStack — nothing is left outside the shelf;
- every refusal is listed in **Show last sync report** and counted in the status bar; the note you are on shows its own state (**synced**, **not yet synced**, **⚠ refused**, **⚠ not synced** — click it for the reason);
- refused actions are not retried by automatic syncs until the item changes; **Sync now** retries them (e.g. after the permissions were fixed).

**Read-only use** (e.g. a guest/viewer account that only reads the wiki): set the direction to **Pull**. The vault then mirrors BookStack; nothing is ever sent.

Notes placed where BookStack cannot have them (directly in the sync folder or a shelf, below chapter level, in an unselected shelf folder) are flagged as soon as you create or move them.

## Sync folder

*Settings → Sync folder*: the vault folder that contains your shelves (empty = vault root).

- Paths are tracked relative to this folder, so renaming or moving it (or a folder containing it) in Obsidian is followed automatically, without any re-sync.
- If the folder is missing (renamed outside Obsidian, not created yet), syncing pauses with a message instead of treating every note as deleted.
- Images and attachments may live anywhere in the vault, inside or outside the sync folder.
- **Moving a note or folder out** of the synced shelves (out of the sync folder, or into a shelf folder that is not selected) removes it from BookStack, like deleting it — the local copy you moved is kept as is. Same safety rules as deletions; if the page was edited in BookStack meanwhile it is restored instead. Moving it back later creates a new page. Deselecting a shelf or changing the sync folder setting never deletes anything.

**Moving a dedicated BookStack vault into another vault** (no re-upload, no duplicates):

1. Close Obsidian. Move the shelf folders (and any images they use) of the dedicated vault into a folder of the target vault, e.g. `<main vault>/BookStack/`. Leave the old `.obsidian` and `.trash` folders behind.
2. Copy the old vault's `.obsidian/plugins/bookstack-sync/` folder (settings + sync database) into the target vault's `.obsidian/plugins/`.
3. Open the target vault, set **Sync folder** to `BookStack`, run **Sync now**. The report should show nothing transferred: everything is re-linked in place.

## BookStack permissions from Obsidian

Right-click a synced note or folder → **BookStack permissions…** (or the command *BookStack permissions of the current note*). The dialog loads the item's current permissions from BookStack: whether "everyone else" inherits from the parent, and view/create/edit/delete per role. **Save** applies them in BookStack immediately; nothing is written into your notes.

- Works for pages, chapters, books and shelves. The API token's user needs permission to manage permissions on the item; adding a role that is not listed yet also needs the *Manage roles* permission (an admin token covers both).
- Syncing never changes permissions: edits, renames and moves keep them; new pages and chapters inherit from their book. Note that BookStack books do not inherit from their shelf — set a new book's permissions with the dialog (or BookStack's *Copy permissions to books*).

## Behaviour

- **Change detection** compares each side to what was seen at the last sync (content hash, page revision, name, parent), never clocks across machines.
- **Conflicts** (a note changed on both sides) are resolved per the *Conflicts* setting. With *Ask*, a dialog shows both versions — also when an automatic sync finds the conflict (the dialog opens once that sync is over; everything else keeps syncing). *Skip* leaves both versions as they are; you are asked again when either side changes, or on **Sync now**. An answer is only applied if neither version changed while the dialog was open.
- **Renames and moves** propagate in both directions, including moves done outside Obsidian (detected by content).
- **Deletions** propagate both ways but are never destructive: BookStack items go to its recycle bin, notes are deleted the way Obsidian's *Files and links → Deleted files* setting says (system trash by default). An item is *not* deleted if the other side has unsynced edits — the edited version is restored/re-uploaded instead. Syncs that would delete more items than the *Deletion safety threshold*, or a whole shelf, need confirmation: the dialog opens right away, also for automatic syncs, while everything else keeps syncing. *Delete* applies exactly the list shown (if it changed meanwhile, you are asked again); *Cancel* deletes nothing and is not asked again until the list changes or you run **Sync now**. Waiting deletions and conflicts stay counted in the status bar (⚠).
- A book removed from a synced shelf in BookStack is left alone locally (it is no longer synced).
- **Show last sync report** (command palette) lists what happened, warnings and errors.
- If something goes wrong, **Reset sync state** (settings) forgets all links; the next sync re-pairs items by path and content, asking when they differ. It never deletes anything.

### Upgrading from 1.x

The 1.x sync database is migrated automatically on first load (a backup is kept as `bookstack-sync.v1-backup.json` in the plugin folder). Migration never deletes anything: inconsistent 1.x entries are simply re-paired by path.

Note: if you sync your `.obsidian` folder between devices (e.g. Obsidian Sync), the plugin’s state file travels too. Prefer enabling the plugin on one device only, or exclude `bookstack-sync.json` from that sync.

## Development

Requires Node 22 (or just Docker).

```sh
npm ci
npm run build        # typecheck + bundle main.js
npm test             # unit tests
```

Integration tests run against a disposable BookStack in Docker — **never** against a real instance:

```sh
docker compose -f docker/docker-compose.yml up -d --wait
docker cp docker/bootstrap-token.php bsync-test-bookstack-1:/tmp/bt.php
docker exec bsync-test-bookstack-1 php /app/www/artisan tinker /tmp/bt.php
BOOKSTACK_URL=http://localhost:6875 npm run test:integration
```

On a Linux Docker host, `sh scripts/integration.sh` does all of the above (this is what CI runs).

End-to-end tests run the plugin in a **real, throw-away Obsidian** (downloaded by [wdio-obsidian-service](https://github.com/jesse-r-s-hines/wdio-obsidian-service)) with a virtual display, against the same throw-away BookStack — everything inside Docker, nothing on the host's desktop:

```sh
sh scripts/integration.sh e2e      # tests in test/e2e/specs (also run in CI)
```

They drive Obsidian the way a user does (its own rename, move and delete, which update links; the dialogs, the status bar, the settings) and check what BookStack really ends up with. Every spec runs twice: in desktop Obsidian, then in Obsidian's mobile mode on a phone-sized screen.

Layout:

- `src/core/` — headless sync engine, BookStack API client, state store (no Obsidian dependency)
- `src/obsidian/`, `src/main.ts` — Obsidian adapters, settings tab, modals, plugin lifecycle
- `test/unit`, `test/integration` — vitest suites; `test/support/obsidian-mock.ts` lets the real plugin class run headless

### Releasing

```sh
# release candidate (test build) from any pushed commit
git tag 2.1.0-rc.1 && git push origin 2.1.0-rc.1

# stable: bump package.json, manifest.json and versions.json to 2.1.0 in an MR, merge it, then
git tag -a 2.1.0 -m "BookStack Sync 2.1.0" origin/main && git push origin 2.1.0
```

Each tag pipeline runs the tests, builds, uploads `main.js`, `manifest.json`, `styles.css` and the zip
to the package registry and creates the GitLab release. A stable tag is also published as a GitHub
release (`release:github`), which is what Obsidian's community directory installs from: the job
fast-forwards GitHub's `main` to the released commit (never forced), pushes the stable tag, then
creates the release with the files. RC tags and branches never go to GitHub. It needs the CI/CD
variables `GITHUB_REPO` (`owner/name`) and `GITHUB_TOKEN` (protected + masked, fine-grained token
with *Contents: read and write* on that repository; version tags `*.*.*` are protected tags so the
job sees them); without them it is skipped. A release candidate ships its version only in
the packaged `manifest.json`; the repository manifest changes on stable releases only.
Cleanup (same policy as philibert): an RC deletes every older RC; a stable release deletes all
RCs and keeps the last 3 stable releases and packages.

## Useful docs

- BookStack API: https://demo.bookstackapp.com/api/docs
- Obsidian plugin API: https://docs.obsidian.md/Reference/TypeScript+API

## License

[MIT](LICENSE)
