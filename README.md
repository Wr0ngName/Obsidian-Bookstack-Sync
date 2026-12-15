# BookStack Sync

**Write in Obsidian, publish to your BookStack wiki — and keep both in sync.**

BookStack Sync mirrors your [BookStack](https://www.bookstackapp.com/) shelves, books, chapters and pages as folders and notes in your vault, in one direction or both. Edit a note, and the page follows; edit the page, and the note follows. Images, attachments, links between pages and tags come along, exactly as written.

![A conflict between Obsidian and BookStack, shown side by side with the differences marked](https://raw.githubusercontent.com/Wr0ngName/Obsidian-Bookstack-Sync/main/docs/screenshots/conflict.png)

## Why BookStack Sync

- **Your text stays your text.** Pages travel as Markdown, both ways, with no HTML conversion in between: what you write is what BookStack gets, and what comes back is what you wrote.
- **The whole structure, both ways.** Shelves, books, chapters and pages map to folders and notes. Renames and moves in Obsidian (or in BookStack) are followed — even moves made outside Obsidian.
- **Links and embeds that work on both sides.** `[[Note]]`, `[[Note#Heading]]` and `![[Note]]` become real BookStack links, heading anchors and page includes; links written in BookStack become links in your notes, in your own link style.
- **Images and files included.** Embedded images and linked files are uploaded with the note; images and attachments added in BookStack are downloaded into your attachment folder.
- **Tags and properties.** The `tags` property and inline `#tags` are the page's BookStack tags; your other properties stay in Obsidian.
- **Safe by design.** Nothing is ever deleted silently: deletions go to BookStack's recycle bin or your trash, large deletions ask first, and in two-way sync an item edited on the other side is never deleted. Conflicts show both versions side by side with the differences marked.
- **Respects BookStack permissions.** Works with any account (no admin needed), including read-only ones; actions BookStack refuses are reported, never lost. Edit a page's permissions right from Obsidian.
- **Private.** Talks only to your own BookStack. No telemetry. Your API token is kept in Obsidian's secret storage, not in your vault.
- **Desktop and mobile.**

| | |
|---|---|
| ![A synced note with its status in the status bar; the synced shelf folder has a mark in the file explorer](https://raw.githubusercontent.com/Wr0ngName/Obsidian-Bookstack-Sync/main/docs/screenshots/note.png) | ![The plugin settings](https://raw.githubusercontent.com/Wr0ngName/Obsidian-Bookstack-Sync/main/docs/screenshots/settings.png) |

## Quick start

1. **Install** — *Settings → Community plugins → Browse*, search for **BookStack Sync**, install and enable it.
2. **Create an API token in BookStack** — *your profile → API Tokens*. The account needs the **Access system API** permission (admin rights are not needed).
3. **Connect** — in the plugin settings, enter your BookStack URL (without `/api`), the token ID, and the token secret (**Change** stores it in Obsidian's secret storage), then click **Test connection**.
4. **Choose what to sync** — pick the direction (*Pull*, *Push* or *Both*) and turn on the shelves you want.
5. **Sync** — click the BookStack item in the status bar, or run **Sync now** from the command palette. Choose *Live* mode to sync automatically after edits and every few minutes.

> Tip: set a **Sync folder** (e.g. `BookStack/`) to keep your wiki in one folder of a larger vault. Nothing outside it is ever synced, renamed, moved or deleted.
>
> Shelves can also live anywhere else in your vault, each in its own place: give a shelf a **Location** in the settings (optional), or simply move its folder in the file explorer — the sync follows. Every synced shelf folder carries a small mark in the file explorer, so you always see what syncs.

## How your vault maps to BookStack

```
<Sync folder>/
  <Shelf>/                           → shelf
    <Book>/                          → book on that shelf
      <Page>.md                      → page in the book
      <Chapter>/                     → chapter
        <Page>.md                    → page in the chapter
```

- A shelf can sit somewhere else than the sync folder (its **Location**): `Work/Projects/<Shelf>/…` — the rest is the same.
- Only Markdown notes become pages. Folders without notes (e.g. `_attachments`) never become books or chapters.
- A note placed where BookStack cannot have it (directly in a shelf folder, or deeper than a chapter) is not synced — the plugin says so as soon as you put it there.
- Names that cannot be file names keep their exact BookStack name; locally, `\ / : * ? " < > |` become `_`, and `#` becomes the look-alike `＃` (Obsidian cannot link to a name with `#`).

## Staying in control

- **Conflicts** — when a note changed on both sides, a dialog shows both versions side by side, the changed words marked, and you choose (or set a default: keep Obsidian's, keep BookStack's, or skip). The discarded version stays recoverable: BookStack keeps page revisions, Obsidian keeps file-recovery snapshots. In *Push only* or *Pull only*, one side mirrors the other: nothing to choose. Links Obsidian updates after a rename never count as your edits.
- **Deletions** — propagate both ways, but to BookStack's recycle bin or your trash (following Obsidian's *Deleted files* setting). Above your *Deletion safety threshold*, or for a whole shelf, a dialog lists exactly what would go; *Cancel* deletes nothing.
- **What is waiting** — the status bar shows the state of the open note (synced, not yet synced, refused, not synced) and anything waiting for you. On phones, which have no status bar, a notice reminds you when you come back to Obsidian.
- **Sync report** — the command *Show last sync report* lists everything that happened, with warnings and errors.

## Settings at a glance

| Setting | What it does |
|---|---|
| Direction | *Pull* (BookStack → Obsidian), *Push* (Obsidian → BookStack) or *Both*. A read-only account: choose *Pull*. |
| Mode | *Manual* (status bar / *Sync now*) or *Live* (after edits, plus a periodic check of BookStack). |
| Conflicts | *Ask* (the dialog), or always keep one side, or skip. |
| Deletion safety threshold | Above this many deletions in one sync, ask first. |
| Download limit | Images and files larger than this stay BookStack links (0 = never download). |
| Keep the BookStack ID in each note | Optional: adds `bookstack: page/123` to each synced note, so a note is recognised for certain after it was moved outside Obsidian and edited, or if the plugin's sync data is lost. Off by default. |
| Sync folder / shelves | Where your shelves live (one sync folder, and optionally a location per shelf), and which ones sync. |
| Ignored files and folders | Never synced (default `*.excalidraw.md`). |

## Commands

- **Sync now** — sync immediately (also asks again about anything you postponed).
- **Show last sync report** — what the last sync did.
- **BookStack permissions of the current note** — view and edit the page's BookStack permissions (also in the right-click menu of synced notes and folders).

## Privacy and network use

- Connects **only to the BookStack server you configure**, with your API token, to read and write the shelves you select.
- No telemetry, no analytics, no third-party services.
- The token secret is kept in Obsidian's secret storage on each device, outside the vault (it does not travel with Obsidian Sync, git or backups).
- Writes in your vault only inside the synced shelves' folders, plus downloaded images and files in your attachment folder.

## Limitations

- BookStack's drawings (draw.io) stay links to BookStack; they are not downloaded.
- Pages written with BookStack's visual (WYSIWYG) editor are converted to Markdown by BookStack when pulled; once edited in Obsidian, they are saved back as Markdown pages.
- A section or block cannot be embedded in BookStack: `![[Note#Heading]]` and `[[Note#^block]]` become links to the page or heading.
- Shelves are selected as a whole (not individual books).

## FAQ

**Will installing or updating change my notes?** No note is rewritten and no page is re-sent just because of a new version; new behaviour applies to a note the next time it is edited. When an update does need to touch notes (e.g. repairing links), the sync notice says how many.

**Can I use it on several devices?** Yes. Enter the token secret once on each device. Each device keeps its own sync data, so a new device, or one receiving notes through Obsidian Sync, pairs its notes with their pages and never takes a note not copied yet for deleted. *Keep the BookStack ID in each note* additionally lets any device recognise every note for certain.

**What happens if I rename or move a note?** The page is renamed or moved in BookStack (links to it keep working: BookStack links use permanent IDs). The same goes the other way.

**And if I move a note out of the synced shelves?** Into any folder that is not a selected shelf: nothing syncs it there, so its page leaves BookStack, like a deletion (recycle bin, large numbers ask first). The note itself stays exactly as it is.

**Can my shelves be in different folders?** Yes. A shelf is in the sync folder unless you give it a *Location* (settings → Synced shelves), or move its folder elsewhere in the file explorer: the sync follows the folder, and nothing changes in BookStack. A shelf's folder keeps the shelf's name, and cannot be inside another shelf's folder (the sync stops and says so).

**I deleted a lot of notes by mistake.** If the deletion was above the safety threshold, the plugin asked before deleting anything in BookStack. Otherwise the pages are in BookStack's recycle bin, and your notes in your trash.

**Something looks wrong.** Run *Show last sync report*. Raise *Log level* in the settings to see details in the developer console. *Reset sync state* forgets all links between notes and pages; the next sync re-pairs them by path and content, asking when they differ — it never deletes anything.

More details: [complete reference](docs/REFERENCE.md) — how links, images, tags, permissions, moves and deletions behave in every case.

## Support and development

Bugs and ideas: [issues](https://github.com/Wr0ngName/Obsidian-Bookstack-Sync/issues). Development happens on [GitLab](https://dev.web.wr0ng.name/wrongname/obsidian-bookstack-sync) (merge requests, release candidates); see [CONTRIBUTING.md](CONTRIBUTING.md). Every release is tested against a real BookStack and in a real Obsidian, on desktop and in mobile mode.

## License

[MIT](LICENSE)
