# Changelog

## 1.0.2

- The API token secret is no longer kept in the vault. It was in plain text in the plugin's `data.json`, which travels with the vault (Obsidian Sync, git, backups). It now lives in Obsidian's secret storage, per device and outside the vault (encrypted with the system keychain where there is one; Obsidian shows "Secrets are not encrypted" where there is none). On update, each device moves its secret there (named `bookstack-sync-token`) and removes it from `data.json`, with a notice; an existing secret of that name with another value is never overwritten. A device that receives the cleaned `data.json` before having its own copy does not sync and says so, once, also for automatic syncs: enter the secret there once (*Settings → BookStack Sync → API token secret → Change*).
- Fixed: images inserted with BookStack's editor were not downloaded. The editor shows a resized copy linked to the full image, `[![name](…/scaled-1680-/x.png)](…/x.png)`; the image is now downloaded (the original, not the resized copy) and shown from the vault, still clickable to the full image in BookStack. A page synced earlier gets its image the next time it changes in BookStack.
- Fixed: a local image placed inside a link, `[![](pic.png)](https://…)`, was mistaken for a link to the picture when uploading.
- Fixed (phones): the conflict dialog's buttons did not fit the screen and "Keep Obsidian version" was cut off; dialog buttons now wrap onto several lines, and the two versions of a conflict are shown one above the other.
- Phones and tablets (no status bar): after "Cancel" on a deletion dialog or "Skip" on a conflict, a notice says what now waits and that "Sync now" asks again; while something waits (deletions, conflicts, refusals, errors), coming back to Obsidian shows it again in a notice, at most every 30 minutes. Nothing waiting, nothing shown.
- More end-to-end tests in a real Obsidian, also in Obsidian's mobile mode: syncing (create, edit, rename and move with Obsidian updating links, delete), conflict and deletion dialogs from automatic syncs, the note status, the permissions dialog and the "Tags:" line conversion.

## 1.0.1

- Fixed: "Test connection" in the settings froze Obsidian entirely (Obsidian 1.13+ opens Settings in its own window; a promise in the button handler resolved to an Obsidian component, which has a then() method, and waited on it forever). A lint rule now forbids the pattern.
- The plugin is now also tested in a real Obsidian (end-to-end tests in a throw-away Obsidian, in CI).

## 1.0.0

First public release, listed in Obsidian's community plugins directory. Requires Obsidian 1.13 or later.

Complete rework of the original plugin's sync engine. Installs of the original version (and of the 2.0.x test builds published on the project's GitLab) are migrated automatically (backup kept).

### Tags, properties and links
- Note properties (YAML frontmatter) are never sent to BookStack — earlier versions put the whole block into the page. The `tags` property holds the page's BookStack tags; other properties are kept untouched on pulls, and editing them sends nothing.
- BookStack tags with spaces, dots or values round-trip exactly (remembered per note); tags typed in Obsidian reach BookStack as typed. Notes with the older `Tags:` last line keep working as they are; *Settings → Advanced → Move old "Tags:" lines into properties* converts them on request (shows the count, asks first, BookStack untouched).
- Upgrading changes no note and re-sends no page by itself: new behaviours apply to a note when it is next edited.
- Links between notes become BookStack links: `[[Note]]`, aliases, paths and `[label](Note.md)` via BookStack's permanent links, `[[Note#Heading]]` / `[[#Heading]]` to BookStack's real heading anchors, and `![[Note]]` as a page include. Links to notes that are not synced stay as written and become real links once their target syncs (also later in the same sync); they go back to as written if the target stops being synced. Links written in BookStack's editor become links written the way you write them in Obsidian (wikilinks or markdown links, link format); existing links are never rewritten. Everything round-trips exactly.
- A link never makes anything sync (shelves not selected, ignored notes, notes outside the sync folder, the sync direction), and deselecting a shelf never breaks links to its pages in BookStack.
- Fixed: a link to a note with a dot in its name (`[[Release v1.2]]`) was uploaded as an attachment; a same-page `[x](#heading)` link counted as a tag; attachment links could not be restored on iOS older than 16.4.

### For the community directory
- Named **BookStack Sync**; MIT license; README states what the plugin accesses over the network.
- Settings use Obsidian's declarative settings API: every setting appears in Obsidian's settings search.
- Notes deleted by the sync follow Obsidian's *Deleted files* setting (system trash by default).
- The developer console only shows errors by default (log level setting); dialog styling lives in `styles.css` using the theme's variables.
- Code checked with Obsidian's own review rules (eslint-plugin-obsidianmd) in CI.

### Fixed
- Syncing could freeze until Obsidian was restarted after renaming/moving a file outside the synced folders (e.g. an image at the vault root), renaming any synced folder, or any API error during a rename/delete.
- Choosing “None” at first run enabled push-like behaviour (local deletions deleted BookStack pages).
- In push mode a conflict overwrote BookStack even when “BookStack” or “Cancel” was chosen.
- Closing a dialog with Esc could hang the plugin or the sync forever.
- The periodic BookStack check kept running after disabling live sync or the plugin, and was duplicated when re-enabled.
- Database corruption: removing an unknown entry deleted the last entry instead; folder deletion left orphaned entries.
- Pages were created in the wrong book (shelf id used as book id), folders in chapters created stray books, binary files were pushed as pages, empty notes could not be created in BookStack.
- Remote renames did not propagate to the vault; local moves were only partly applied in BookStack.
- Changes were detected by comparing clocks across machines (missed or phantom updates).
- The API secret field corrupted the secret when edited; listing failed entirely without recycle-bin (admin) permissions.
- Emptying a chapter or book folder (moving its notes elsewhere) and deleting it before the next sync left the empty chapter/book in BookStack until a later sync; the moves and the deletion now happen in the same sync. A container still holding an item whose move BookStack refused is never deleted.

### Permissions
- Works with any BookStack user, not just admins: an action BookStack refuses (HTTP 403) no longer aborts the sync or blames the token. The rest syncs; the refused item is kept locally (a refused deletion is restored); a new book that cannot be put on its shelf is not left behind in BookStack; refusals are reported, counted in the status bar, not retried in the background until the item changes, and retried by "Sync now".
- Only an invalid token (401) or a user without "Access system API" stops a sync, with a precise message.
- Status bar indicator for the active note (synced / not yet synced / refused / not synced, with the reason); notes created or moved where they can never sync are flagged immediately; automatic syncs only notify new problems.
- A refused change leaves BookStack as it was: a refused page edit does not replace or delete its images (and removes any it had uploaded), a book is never left on two shelves, a refused shelf deletion deletes none of its books, and a successful rename is not re-sent while a move is refused. A note moved into a folder BookStack refused still has its edits synced.
- Refusals never loop: a book that cannot be shelved is not re-created on every sync, a refused "keep mine" conflict is not asked again, and a refusal is forgotten once it no longer applies (edit reverted, note deleted) or follows the note when renamed.
- Tested with Admin, Editor, read-only Viewer, users without shelf-edit / delete / create / edit rights (and combinations), and per-shelf, per-book and per-page restrictions.

### Added
- Images embedded in notes are uploaded to the page's BookStack image gallery and shown inline; other linked files become page attachments. Links are converted back when pulling, so notes stay unchanged.
- Images and linked attachments of BookStack pages are downloaded into the vault's attachment folder when pulling and linked as `![[…]]`/`[[…]]` (size limit setting, shared images downloaded once, never deleted from BookStack).
- **Sync folder** setting: the shelves can live in a vault sub-folder (e.g. `BookStack/`); nothing outside it is touched. Renames/moves of that folder are followed; syncing pauses if it is missing. A dedicated vault can be moved into a sub-folder of another vault without any re-upload.
- Moving a note or folder out of the sync folder removes it from BookStack (recycle bin; local copy kept), with the usual deletion safeguards. Moved to a place inside the sync folder where it cannot sync (e.g. a folder that is not a selected shelf), it is kept in BookStack as it was, flagged "not synced", and syncs again once moved back. (Without a sync folder, leaving the selected shelves counts as leaving.)
- Embedded images/attachments stay tied to the file they were synced with: a same-named file added elsewhere is never uploaded instead.
- Files downloaded from BookStack are linked by full vault path, with link-safe file names.
- BookStack permissions dialog for synced notes and folders (right-click → *BookStack permissions…*, or command): inheritance, “everyone else” and per-role view/create/edit/delete, applied immediately.
- A picture or attachment moved/renamed in the vault keeps its BookStack image/attachment (matched by content) instead of being uploaded again.
- Folders without notes (attachment folders) are never turned into books/chapters; “Ignored files and folders” setting (default `*.excalidraw.md`).
- Three-way change detection, rename/move propagation both ways (including moves made outside Obsidian).
- Conflict dialog with both versions side by side, “apply to all”, and a conflict policy setting.
- Automatic syncs open the conflict and deletion-confirmation dialogs right away (no need to run “Sync now”); everything else keeps syncing meanwhile. An answer applies only to exactly what was shown; *Skip*/*Cancel* is not asked again until it changes. Waiting decisions stay counted in the status bar.
- Deletion safety threshold with confirmation; deletions never discard unsynced edits.
- Status bar indicator, “Show last sync report”, “Test connection”, “Reset sync state”.
- Automatic retry with back-off for rate limits (HTTP 429) and transient server/network errors.
- Works on mobile (uses Obsidian’s request API; axios removed).
- CI pipeline with unit + integration tests against a real BookStack in Docker, and tagged releases.

### Changed
- Minimum Obsidian version 1.4.0.
- The “Sync Note with BookStack” command was removed; use “Sync now” (the sync is incremental and fast).
