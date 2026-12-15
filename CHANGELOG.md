# Changelog

## 1.2.0

- New: shelves can live anywhere in the vault. Optional — by default every shelf is still in the sync folder. Give a shelf a **Location** (settings → Synced shelves), or just move its folder in the file explorer: the sync follows the folder, and nothing changes in BookStack. Renaming a shelf folder still renames the shelf, wherever it is. A shelf folder cannot be inside another shelf's folder (the setting refuses it; if moved there, syncing pauses and says so). Before, moving a whole shelf folder out of the sync folder removed its pages from BookStack (after asking); now the shelf simply syncs from its new place.
- New: every synced shelf folder has a small mark in the file explorer, wherever it is, so you always see what syncs.
- Fixed: the shelf list in the settings showed the shelves as they were when Obsidian started — a shelf folder created, renamed or moved since, or a shelf selected by a sync rename, appeared only after a restart. It is now kept up to date, also while the settings are open.
- Fixed: setting the sync folder to a folder that would put one shelf's folder inside another's is refused (as for a shelf's location).
- Tests, in a real Obsidian (desktop and phone) against a real BookStack: shelves placed elsewhere — notes created, edited (also in Live mode), deleted, moved in, out and between shelves; the shelf folder moved, renamed, nested in another shelf, its location missing, deleted (asked first); the sync folder moving with a shelf placed inside it; after a restart; the Location typed with the keyboard; the mark in the file explorer, in pop-out windows too; the upgrade from 1.1.4.
- Docs: the FAQ on several devices now describes the per-device sync data of 1.1.3.

## 1.1.4

Found by testing the last code lines no test ran (each now covered by a test against a real BookStack, or clicked in a real Obsidian):

- Fixed: a case-only rename interrupted by a crash, when both the old and the new name had been taken by other notes meanwhile, could send one of those other notes' text over the page. The note now stays under its temporary name, with a warning to rename it by hand.
- Fixed: a case-only rename interrupted by a crash that could not be finished at the next start (file locked) could take the note for deleted and delete its page. It is now retried at the next sync.
- Fixed: a shelf renamed in BookStack to the name of a folder already in the vault (not a synced shelf) gave an error at every sync. The folder is left alone, with a warning.
- Tests: the first-start dialog, the "Last sync" report (and its long lists), changing the sync folder, *Reset sync state* and removing a role in the permissions dialog, clicked in a real Obsidian, desktop and phone; permissions BookStack refuses or cannot be reached; Push only re-sending a page deleted in BookStack; Pull only keeping an edited note whose page was deleted; renames that cannot happen as planned.

## 1.1.3

From a risk analysis of real use (docs/RISKS.md), each risk tested in a real Obsidian or against a real BookStack.

- Fixed: with Obsidian Sync (or any tool that copies the `.obsidian` folder), a device could receive the plugin's sync data before all the notes, take the notes not copied yet for deleted, and delete their pages in BookStack — without asking when fewer than the deletion threshold. Each device now keeps its own sync data (as Syncthing and other sync tools do): a new device pairs its notes with their pages and downloads what is missing, never deleting. The sync data shared by earlier versions is taken over by each device, and until a sync completes there, a missing note is downloaded again, never deleted (a note you meant to delete just needs deleting again).
- Fixed: a page saved in BookStack (by a colleague) at the very moment the sync was sending the same note was overwritten. The sync now checks just before sending; it becomes a conflict at the next sync.
- Fixed: when the connection dropped right after an image was uploaded, the image could stay in BookStack unused, and a second copy was uploaded by the next sync. Such uploads are now noted and removed by the next sync.
- Tests: the connection lost or BookStack failing at successive points of a sync (nothing duplicated or lost after the next one), pages written with BookStack's visual editor (never re-sent unless edited), a note with everything Obsidian users write (unchanged both ways), two devices sharing notes through Obsidian Sync, the new per-device sync data — in a real Obsidian, desktop and phone, and against a real BookStack.

## 1.1.2

A full code review of 1.1.1, with a regression test for every fix (most against a real BookStack).

**Never overwrite, never lose**
- A skipped conflict is now left alone for the rest of the sync: before, a link to a note created in the same sync could push the Obsidian version over the BookStack edit.
- "Keep Obsidian version" is applied only if BookStack did not change while the dialog was open; otherwise you are asked again.
- An edit saved in Obsidian while a page (and its images) was downloading is never overwritten.
- An image changed in Obsidian while the page's text was edited in BookStack: both are kept (BookStack's text, your image). Before, this was a conflict, and "Keep Obsidian version" discarded the BookStack text.
- A book deleted in BookStack whose folder still holds other files is no longer re-created in BookStack.
- One rule for moving a note out of the synced shelves: wherever it goes (out of the sync folder, or into a folder that is not a selected shelf), its page leaves BookStack, exactly like a deletion (threshold and confirmation included); the note itself is never touched. Since 1.0.0 a note moved to such a folder *inside* the sync folder was instead kept in BookStack, not synced. Notes left that way are removed from BookStack at the first sync (asked first if there are more than the deletion threshold).
- The deletion threshold counts every deletion of a sync, not each list separately; several lists held by background syncs are asked about together, and each answer applies to its own list.
- A new note whose images or links could not be sent is retried, instead of keeping BookStack's raw version as "synced".
- A note that cannot be read or written (locked file) no longer stops the whole sync.

- Links Obsidian rewrites when a note they point to is renamed or moved (by you, or by the sync after a rename in BookStack) are no longer taken for your edits: no false conflicts (in Pull only, such a note was asked about at the next BookStack edit), and a link kept from the last sync is never written back with the old name (it led nowhere).
- **Push only** and **Pull only** are mirrors: a note changed on both sides is no longer a question. Push only: the vault's version goes to BookStack (kept in its revisions); a page changed only in BookStack is reported once instead of being downloaded again at every sync. Pull only: BookStack's version replaces the note (kept in Obsidian's File recovery).
- A tag renamed in BookStack only by its capitals (or a space for "_") is now noticed: with an edit in Obsidian at the same time, you are asked, instead of the rename being silently undone.
- After the sync data is lost (reinstall, new device, *Reset sync state*), notes are paired with their pages without false conflicts: images and attachments both sides already have are recognised by their content (never downloaded or uploaded again), links to pages paired later in the same sync compare equal.
- A note deleted in Obsidian and another one with the same text created later (two notes from one template) are no longer taken for one note moved: the page is deleted and a new one created. A move made by another program is still recognised (the note disappears and reappears at the same moment).

**Reliable connection**
- Requests time out (1 minute, uploads 5 minutes) instead of waiting forever.
- Creating something is never retried after a network error or server error, so a slow server can no longer get duplicate pages, images or attachments. Rate limits (429) are still waited for and retried.
- If BookStack returns fewer items than it announced, the sync stops without changing anything (it used to skip items).
- An expired API token is reported as such, and refusals show BookStack's own message.

**Plugin lifecycle**
- Disabling or updating the plugin during a sync stops it cleanly, closes its dialogs and saves the sync data.
- If the sync data cannot be saved (disk full…), the sync stops with a clear message instead of carrying on as if saved.
- Settings changed by another device (synced `data.json`) are picked up without restarting Obsidian.
- On phones, configuration problems are shown once as a notice (there is no status bar). The permissions dialog checks the connection settings first.

**Text read and written exactly**
- `[[#Heading]]` and `[[Note|#alias]]` are links, no longer sent as tags; a tag written right after a link (`[[Note]]#x`, `[text](Note.md)#x`) is now sent, as Obsidian counts it (checked in a real Obsidian); tags named like `#constructor` or `#__proto__` work.
- A BookStack page starting with `---` lines is kept as text, not turned into note properties.
- A last line `Tags:` without tags is kept as text. Quoted (`tags: "a, b"`) and empty (`tags: null`) tags properties are read correctly.
- `![[image.png\|300]]` in tables, links with escaped brackets in their text, and BookStack image addresses with parentheses now work.
- Nothing inside code blocks or inline code is ever converted, in either direction (code fences indented in lists and unclosed fences included).
- A link to a note that now names another page (the old page was deleted and a new one created) goes to the new page.

**Files, renames, retries**
- An image used by several pages is replaced once when changed, not once per page.
- An image BookStack refuses to update is retried when the file changes again, not at every sync. A file that could not be downloaded (error, or over the size limit) is downloaded at the page's next download (once the limit allows it).
- An image whose first upload failed is deleted from BookStack when it is no longer used, like any image the plugin uploaded.
- Errors deleting no-longer-used files in BookStack are reported instead of being ignored.
- A rename sent to BookStack while a move waits for its folder is kept; a later rename is no longer undone.
- A page renamed in BookStack to the name of a folder holding only images gets a free name, instead of failing every sync.
- An interrupted rename is completed safely, and a renamed shelf stays selected.
- Names Windows cannot use for files (`CON`, `aux`…) get a "_"; a long name is never cut to end with a dot.
- A page linking to a note whose deletion is waiting for your confirmation is no longer downloaded again at every sync.
- Refused updates caused by a changed image or link are not retried by every background sync.
- Renaming a note in the vault keeps the characters BookStack has that a file name cannot hold: "Q_ Why_" renamed "Q_ Why not_" makes the page "Q: Why not?" (it became "Q_ Why not_").
- A link whose text is an image — `[![photo](photo.png)](Other note.md)`, or a thumbnail linking to a big image — goes to BookStack as an image linking to the page or file, and comes back exactly as written.
- An image over the download limit is not downloaded at all (its size is asked first; before, it was downloaded, then dropped).
- An image BookStack's editor shows resized (`…/scaled-1680-/…`) that the vault already has is not downloaded again.
- Faster on large vaults: moving a folder of notes is handled once for the folder (it was once per note, rescanning everything each time), links are resolved against an index built once per sync, files shared between pages are looked up in an index.
- Checked against BookStack: moving a book between shelves keeps on them the books the token's user cannot see.

## 1.1.1

- Fixed: the **BookStack permissions** dialog did not open for a user who may manage permissions but does not have BookStack's "Manage roles" permission (a usual non-admin setup): listing all roles is refused to such a user, and since 1.0.0 that refusal aborted the dialog with a message wrongly saying the user may not manage the item's permissions. The dialog now opens with the roles already set on the item, says why other roles cannot be added, and saves. Error messages now say exactly what was refused (managing this item's permissions, or the token itself).
- Tests: the dialog is now exercised in a real Obsidian with an admin token and with a non-admin permission manager, saving changes through its own controls and checking BookStack.

## 1.1.0

- Conflicts are shown side by side: Obsidian's version on the left, BookStack's on the right, lines aligned, the words that differ marked, lines on one side only coloured, unchanged stretches folded. On phones, the two versions of each changed line are stacked.
- New setting *Keep the BookStack ID in each note* (off by default): every synced note carries one property, `bookstack: page/123`, written once. A note is then recognised for certain even when it was moved outside Obsidian and edited, or when the plugin's sync data is lost (reinstall, new device): it is linked back to its page instead of being matched by name and content, and BookStack follows the note's current name and place. A copy of a note (same ID twice) becomes a new page, and is reported. The property never goes to BookStack; turning the setting off leaves existing properties in place.
- Tags written in the text now follow Obsidian's own rules exactly (checked against Obsidian's tag parser in a real Obsidian): tags right after formatting marks (`**#bold**`, `_#italic_`, `==#highlight==`, `~~#strike~~`), after `[`, and emoji tags (`#🚀rocket`) are now sent to BookStack; `(#x)`, `,#x`, `;#x` and tags inside HTML comments, which Obsidian does not count, no longer are. Upgrading changes no note: a note is sent with its corrected tags the next time you edit it, and a BookStack tag Obsidian no longer sees in the text appears in the note's `tags` property at the next download, so nothing is lost.
- Fixed: a shelf deleted on both sides (its folder and its BookStack shelf) stayed selected in the settings, and a folder or shelf of the same name created later would have started syncing by itself. The next sync removes it from the synced shelves, with a notice; the settings mark a selected shelf that exists nowhere.
- README rewritten for users (what it does, quick start, screenshots, limitations, FAQ); the complete behaviour reference moved to `docs/REFERENCE.md`, development notes to `CONTRIBUTING.md`.

## 1.0.3

- Fixed: an image downloaded into a folder whose name has "&" (e.g. a book "DIY & Handcrafting") was "not found" in Obsidian. Markdown links to downloaded files were fully percent-encoded ("&" as "%26"), which Obsidian does not read back. They are now written the way Obsidian follows (verified in a real Obsidian: spaces, "%", brackets, parentheses and accents encoded; "&" and the like kept). Links written that way by earlier versions are repaired in the notes by the next sync — only those exact links, BookStack unchanged — and the sync notice says how many.
- Fixed: images of a page downloaded for the first time went to the vault root when Obsidian's attachment location is relative to the note ("Same folder as current file" / "In subfolder under current folder"): the note did not exist yet when its files were placed. They now go where the setting says. (Files already downloaded to the root stay where they are; their links work.)
- "#" in BookStack names: Obsidian cannot link to a note or folder whose name has "#" (in a link it always starts a heading — even links Obsidian writes itself break). Books, chapters, pages and shelves named with "#" in BookStack now get "＃" (the full-width sign, which looks the same) in the vault; BookStack keeps "#" exactly, in both directions (renames included). Notes and folders an earlier version created with "#" are found again (never duplicated) and renamed once through Obsidian, which updates every link to them; the sync notice says how many.
- In a folder of your own whose name has "#" (e.g. the sync folder), a downloaded file is linked by its name — the only link Obsidian can follow there — and the plugin keeps that name unique in the vault: it downloads to a free name ("pinout 1.png"), and if another file of the same name appears later, renames its downloaded file so Obsidian keeps showing the right one. Links written there by earlier versions are repaired.
- Fixed: links between notes whose path has "]" (a book "Café [beta]", a page "Notes [draft]") or parentheses (Obsidian writes "Tools%20(old)/Page.md" in markdown links) were not recognised when sending: BookStack received the raw Obsidian link instead of its own page link.
- Fixed: with markdown links, a "%" in a folder name ("50% Done") gave links Obsidian cannot follow (Obsidian itself writes "50%%20Done"); the plugin now writes "%25".
- Fixed: after a folder holding downloaded files was renamed or moved (e.g. a book renamed in BookStack), the next download of that page could write the old path of those files.
- Tests: a real-Obsidian end-to-end suite with real-world names (& # % ( ) [ ] ^ + , ' accents, emoji), a sync folder, every attachment-location setting and link style; it checks with Obsidian's own link resolution that every link and image of every synced note is found, that sending every note back gives BookStack the same content, and that a second sync changes nothing.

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
