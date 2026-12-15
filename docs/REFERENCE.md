# BookStack Sync — complete reference

How the plugin behaves in every case. For an overview and a quick start, see the [README](../README.md).

## Vault layout

The shelves are folders directly inside the **sync folder** (setting; empty = vault root), or wherever you placed them (see [Shelf locations](#shelf-locations)). Nothing outside the shelves' folders is ever synced, renamed, moved or deleted.

```
<Shelf>/                           → shelf
<Shelf>/<Book>/                    → book (on that shelf)
<Shelf>/<Book>/<Page>.md           → page directly in the book
<Shelf>/<Book>/<Chapter>/          → chapter
<Shelf>/<Book>/<Chapter>/<Page>.md → page in the chapter
```

- Only Markdown notes become pages. Folders that contain no note (e.g. an `_attachments` folder) never become books or chapters, so attachments can live anywhere.
- Notes directly in a shelf folder, or below chapter level, cannot exist in BookStack: they are not synced, the note's status says why, and a notice appears as soon as you create or move one there.
- *Ignored files and folders* (setting, default `*.excalidraw.md`) are never synced.
- **Names.** The BookStack name is always kept exactly. Locally, characters that cannot be in a file name (`\ / : * ? " < > |`) become `_`, and `#` becomes the full-width `＃` (it looks the same; Obsidian cannot link to a note or folder whose name has `#`). Renaming in Obsidian sends `#` back to BookStack. Duplicate names get a ` (2)` suffix locally.

## Sync folder

- Paths are tracked relative to the sync folder, so renaming or moving it (or a folder containing it) in Obsidian is followed without any re-sync.
- If the folder is missing (renamed outside Obsidian, not created yet), syncing pauses with a message instead of treating every note as deleted.
- **Moving a note or folder out** of the synced shelves — into any folder that is not a selected shelf (inside the sync folder or not) — removes it from BookStack, exactly like deleting it: nothing syncs it where it is now. The local copy is never touched. Same safety rules as deletions (threshold, confirmation); if the page was edited in BookStack meanwhile it is restored instead. Moving it back later creates a new page (the old one is in BookStack's recycle bin). Deselecting a shelf or changing the sync folder setting never deletes anything.
- **Moving a dedicated BookStack vault into another vault** without re-uploading: close Obsidian; move the shelf folders (and the images they use) into a folder of the target vault, e.g. `BookStack/`; copy the old vault's `.obsidian/plugins/bookstack-sync/` folder into the target vault's `.obsidian/plugins/`; open the target vault, set **Sync folder** to `BookStack`, run **Sync now**. Nothing is transferred: everything is re-linked in place.

## Shelf locations

Optional: by default every shelf is in the sync folder; a shelf can be anywhere else in the vault.

- **Location of "<shelf>"** (settings → Synced shelves, under each selected shelf): the folder its shelf folder is in. Empty = the sync folder; `/` = the vault root. Changing it moves the shelf folder there, exactly like moving it in the file explorer.
- **Moving a shelf folder** in the file explorer (or a folder that holds it) is followed: the shelf keeps syncing from its new place, nothing changes in BookStack, and a notice says where it now syncs from. Moved back into the sync folder, it is in the sync folder again.
- **Renaming a shelf folder** renames the shelf in BookStack, wherever the folder is; a shelf renamed in BookStack renames its folder where it is.
- A shelf's folder always has the shelf's name. In the sync folder, a folder named like a shelf placed elsewhere is not that shelf: it is not synced (and never deleted).
- A shelf's folder cannot be inside another shelf's folder: the setting refuses it, and if a folder is moved there, syncing pauses with a message until it is moved out (nothing is deleted).
- If a shelf's location is missing (renamed outside Obsidian, or settings from another device), syncing pauses with a message, as for a missing sync folder.
- Notes move between shelves in different places like anywhere else (the page changes book), and links between them work as usual.
- **The mark**: every synced shelf folder has a small mark next to its name in the file explorer, wherever it is.

## Content

- Pages travel as **Markdown** both ways. Pages written with BookStack's visual (WYSIWYG) editor are converted to Markdown by BookStack when pulled; once edited in Obsidian they are saved back as Markdown pages.
- **Properties** (the YAML block at the top of a note) never go to BookStack, except `tags` (below). Pulling a page only touches the `tags` property; editing other properties sends nothing.
- **Upgrading changes nothing by itself**: no note is rewritten and no page is re-sent because of a new version. New behaviours apply to a note the next time it is edited. When an update must repair something in notes (e.g. links an earlier version wrote in a form Obsidian cannot follow), it is done once and the sync notice says how many.

## Tags

- A page's BookStack tags are the note's `tags` property **plus** its inline `#tags`, exactly as Obsidian counts them (tags after formatting marks like `**#tag**`, emoji tags, nested `#a/b`; not in code, not after other punctuation like `(#x`, not in HTML comments). Inline tags stay in the text and are not repeated in the property.
- A nested tag `#a/b` is BookStack tag `a` with value `b`.
- A BookStack tag Obsidian cannot spell (spaces, dots, a value: `status` = `in progress`) is written as a valid Obsidian tag (`status/in_progress`), and its exact BookStack form is remembered, so it goes back unchanged.
- Notes synced by versions before 1.0.0 may end with a `Tags: #a #b` line: they keep working as they are. *Settings → Advanced → Move old "Tags:" lines into properties* converts them when you want (it shows how many notes and asks first; BookStack is not modified).

## Links between notes

- `[[Note]]`, `[[Note|label]]`, `[[folder/Note]]` and `[label](Note.md)` become BookStack **permanent links** (`/link/<id>`), which survive renames and moves on both sides.
- `[[Note#Heading]]` and `[[#Heading]]` point to the heading, using BookStack's own anchor.
- A whole-note embed `![[Note]]` becomes a BookStack **page include** (`{{@id}}`, shown inline). BookStack cannot include a section or a block, so `![[Note#Heading]]` and `[[Note#^block]]` link to the heading / page.
- A link to a note that is not synced (outside the sync folder, not created yet, deleted) stays exactly as written, `[[Note]]`, and becomes a real link as soon as that note syncs.
- Links written in BookStack's editor to synced pages (permanent links, `/books/…/page/…` URLs, includes) become links in your notes the way **you** write links (*Files and links → Use [[Wikilinks]]* and *New link format*). Links already in a note are never rewritten.
- **A link never makes anything sync**: a note in an unselected shelf, an ignored note or a note outside the sync folder is never created in BookStack because a synced note links to it, and nothing from an unselected BookStack shelf comes into the vault because a page links to it. Deselecting a shelf does not break links to its pages in BookStack.
- Links inside code are never touched. Everything comes back exactly as written.

## Images and attachments

- Embedded images (`![[photo.png]]`, `![alt](img/photo.png)`) are uploaded to the page's image gallery and shown inline in BookStack; other linked files (`[[manual.pdf]]`, `[text](docs/spec.docx)`) become page attachments. Links are resolved the way Obsidian does. When pulling, those BookStack addresses are turned back into your original links.
- Images and attachments added **in BookStack** (including images inserted by BookStack's editor, which shows a resized copy linked to the full image) are downloaded into the folder set in Obsidian's *Default location for new attachments*, and linked in a form Obsidian follows. An image used by several pages is downloaded once.
- In a folder of your own whose name has `#`, a downloaded file is linked by its name (the only link Obsidian can follow there); the plugin keeps that name unique in the vault, and renames its downloaded file if another file of the same name appears later.
- Once synced, an embed stays tied to the exact file it was synced with: a same-named file added elsewhere never changes what is uploaded.
- Editing a downloaded image replaces it in BookStack in place (same address). A changed uploaded file is re-uploaded in place; a file no longer referenced is removed from BookStack. Removing a downloaded image from a note never deletes it from BookStack (other pages may use it).
- Files above the *download limit* (default 20 MB; 0 = never download), drawings (draw.io) and images hosted elsewhere stay links. An image's size is asked first, so a large image is never loaded (BookStack's API gives an attachment only together with its content: an attachment is checked once received). A file not downloaded because of an error, or of the limit, is tried again when its page is next downloaded (after the limit was raised). Attachments in BookStack's sidebar that the page text does not link to are not downloaded.

## Changes, conflicts, renames, moves

- **Change detection** compares each side with what was seen at the last sync (content fingerprints, page revision, name, parent) — never clocks across machines.
- **Conflicts** (a note changed on both sides) follow the *Conflicts* setting. With *Ask*, a dialog shows both versions side by side, the changed words marked — also when an automatic sync finds the conflict (the dialog opens once that sync is over; everything else keeps syncing). *Skip* leaves both versions as they are; you are asked again when either side changes, or on **Sync now**. An answer is only applied if neither version changed while the dialog was open.
  - In **Push only** and **Pull only** there is nothing to choose: one side mirrors the other. Push only: the vault's version goes to BookStack (which keeps the replaced one in its revisions); a page changed only in BookStack is reported once and replaced by your next change. Pull only: BookStack's version replaces the note (Obsidian keeps the replaced one in File recovery).
  - What is **not** an edit: links Obsidian rewrites because a note they point to was renamed or moved (by you or by the sync); a property BookStack never sees. Such a note never causes a conflict: if its page changed in BookStack, BookStack's version is taken, with links written to the notes' current names. A link you edit yourself (another text, another target) is an edit.
  - A tag renamed in BookStack, even only its capitals, is a change like any other.
- **Renames and moves** propagate in both directions, including moves done outside Obsidian (recognised by content, or for certain by ID with the setting below). A note deleted in Obsidian is never taken for moved, even if a note with the same text appears later (two notes from the same template): moved by another program, a note disappears and reappears at the same moment.
- **Renaming in the vault keeps BookStack's characters**: a page "Q: Why?" is the note "Q_ Why_" (a file name cannot hold ":" or "?"); renamed "Q_ Why not_" in the vault, the page becomes "Q: Why not?".
- **Keep the BookStack ID in each note** (setting, off by default): every synced note carries `bookstack: page/123`, written once. A note is then recognised for certain even when it was moved outside Obsidian and edited, or when the plugin's sync data is lost (reinstall, new device): it is linked back to its page, and BookStack follows the note's current name and place. A copy of a note (same ID twice) becomes a new page, and is reported. The property never goes to BookStack; turning the setting off leaves existing properties in place.

## Deletions

- Deletions propagate both ways but are never destructive: BookStack items go to its recycle bin; notes are deleted the way Obsidian's *Files and links → Deleted files* setting says (system trash by default).
- An item is **not** deleted if the other side has unsynced edits: the edited version is restored or re-uploaded instead. In **Push only** mode BookStack mirrors the vault, so a note deleted in the vault is deleted in BookStack even if the page was edited there (it stays in BookStack's recycle bin and revisions).
- Syncs that would delete more items than the *Deletion safety threshold*, or a whole shelf, need confirmation: the dialog opens right away, also for automatic syncs, while everything else keeps syncing. *Delete* applies exactly the list shown (if it changed meanwhile, you are asked again); *Cancel* deletes nothing and is not asked again until the list changes or you run **Sync now**.
- A book removed from a synced shelf in BookStack is left alone locally (it is no longer synced).
- A shelf deleted on both sides (its folder and its BookStack shelf) is removed from the synced shelves by the next sync, with a notice, so a folder or shelf of the same name created later never starts syncing by itself.

## What you see

- The status bar shows the open note's state (**synced**, **not yet synced**, **⚠ refused**, **⚠ not synced** — click it for the reason) and the last sync (click it to sync now; ⚠ counts what is waiting: conflicts, deletions, refusals, errors).
- On phones and tablets (no status bar): after *Cancel* on a deletion dialog or *Skip* on a conflict, a notice says what waits; while something waits, coming back to Obsidian shows it again (at most every 30 minutes).
- **Show last sync report** (command) lists what happened, warnings and errors.

## BookStack permissions

The plugin acts as the user who owns the API token, with exactly that user's permissions. Admin rights are not needed.

| Action in Obsidian | BookStack permission needed |
|---|---|
| any sync | the role's **Access system API** permission, and view permission on what is synced |
| edit or rename a note/folder | edit on that page/chapter/book/shelf |
| new note / folder | create pages (chapters, books…) in the parent; a new book also needs **edit on its shelf** |
| delete (or move out of the synced shelves) | delete on the item |
| move a note into another book/chapter | edit **and delete** on the note, and create in the destination |

When BookStack refuses an action, the sync goes on with everything else and nothing is lost:

- a refused edit, rename, move or new item stays exactly as it is locally (unsynced); a refused **deletion** brings the item back from BookStack;
- a new book that cannot be placed on its shelf is removed again from BookStack — nothing is left outside the shelf;
- every refusal is listed in the sync report and counted in the status bar; the note shows its own state;
- refused actions are not retried by automatic syncs until the item changes; **Sync now** retries them.

**Read-only use** (an account that only reads the wiki): set the direction to **Pull**. The vault mirrors BookStack; nothing is ever sent.

**Editing permissions from Obsidian**: right-click a synced note or folder → **BookStack permissions…** (or the command *BookStack permissions of the current note*). The dialog shows the item's permissions (inheritance, and view/create/edit/delete per role); **Save** applies them in BookStack. Works for pages, chapters, books and shelves; the token's user needs permission to manage permissions on the item (adding a role not listed yet also needs *Manage roles*). Syncing never changes permissions. BookStack books do not inherit from their shelf — set a new book's permissions with the dialog (or BookStack's *Copy permissions to books*).

## Security and privacy

- The plugin connects only to the BookStack server you configure, using your API token. No telemetry, analytics or third-party services.
- The API token **secret** is kept in Obsidian's secret storage (*Settings → Keychain*), on each device and outside the vault: it does not travel with the vault. Obsidian encrypts it with the system keychain where there is one, and shows "Secrets are not encrypted" next to it where there is none. The token ID and the secret's name are in the plugin's `data.json`. The token is never logged.
- Versions before 1.0.2 kept the secret in plain text in `data.json`. On update, each device moves it into its secret storage (named `bookstack-sync-token`) and removes it from `data.json`, with a notice. A device that receives the cleaned `data.json` before having its own copy says so and asks for the secret once.
- The plugin lists the vault's files (Obsidian's index) to find the sync folder and to resolve the images and files your notes link to. In the vault it writes only inside the sync folder, plus downloaded files in your attachment folder; outside the sync folder it only reads the files your synced notes embed or link.

## Sync data

- The links between notes and BookStack items, and what each side looked like at the last sync, are kept in the plugin folder, one file per device: `.obsidian/plugins/bookstack-sync/bookstack-sync.<device>.json` — not in your notes (unless you turn on *Keep the BookStack ID in each note*). The device is identified in Obsidian's own per-device storage, never in the vault.
- **Several devices** (Obsidian Sync, or any tool that copies the vault): each device reads only its own sync data, even when the files of the others are copied to it. A device whose own data is not there yet (a new device) pairs its notes with their pages and downloads what is missing — it never takes a note that has not been copied yet for deleted. The single `bookstack-sync.json` of versions up to 1.1.2 is taken over by each device; until a sync completes on that device, a note missing there is downloaded again, never deleted.
- **Reset sync state** (settings) forgets all links; the next sync re-pairs items by path and content, asking when they differ. It never deletes anything.
- Installs of the plugin's earlier versions (before 1.0.0) are migrated automatically on first load; a backup is kept as `bookstack-sync.v1-backup.json` in the plugin folder. Migration never deletes anything.

## Installing manually

Stable versions are on [GitHub releases](https://github.com/Wr0ngName/Obsidian-Bookstack-Sync/releases) and [GitLab releases](https://dev.web.wr0ng.name/wrongname/obsidian-bookstack-sync/-/releases); GitLab also has release candidates (`X.Y.Z-rc.N`, test builds).

1. Download `bookstack-sync-<version>.zip` (or `main.js`, `manifest.json` and `styles.css`).
2. Close Obsidian (or disable the plugin) and extract the zip into `<vault>/.obsidian/plugins/` (it contains a `bookstack-sync/` folder). Your settings (`data.json`) and sync data (`bookstack-sync.*.json`) are kept.
3. Start Obsidian, enable **BookStack Sync** in *Settings → Community plugins*, and run **Sync now**.

Requires Obsidian 1.13 or later, desktop or mobile.
