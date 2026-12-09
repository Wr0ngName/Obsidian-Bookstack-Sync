# BookStack Sync

Obsidian plugin that keeps notes in your vault in sync with a [BookStack](https://www.bookstackapp.com/) instance — both ways, or one way.

> **Development happens on GitLab:** <https://dev.web.wr0ng.name/wrongname/obsidian-bookstack-sync>
> — source code, full documentation, changelog and release candidates.
> This GitHub repository publishes the stable releases that Obsidian's community plugin directory installs.

## What it does

Your vault folders map to BookStack's structure: **shelf / book / (chapter) / page**.

- Two-way sync (or pull-only / push-only): edits, new notes, renames, moves and deletions.
- Conflicts (a note changed on both sides) are shown side by side; you choose which version to keep.
- Mass deletions, and deleting a whole shelf, always ask for confirmation first. Deleted pages go to BookStack's recycle bin and deleted notes to the vault's `.trash`.
- Embedded images and linked files are uploaded as BookStack images and attachments. Images and attachments added in BookStack are downloaded into your vault.
- Optional **sync folder**: the shelves can live in a sub-folder of your vault. Nothing outside it is touched.
- Works with any BookStack user that has API access, not only admins. Actions BookStack refuses are reported and nothing is half-done. A read-only user can mirror content with *pull only*.
- BookStack permissions of a note or folder can be edited from Obsidian (right-click → *BookStack permissions…*).
- Status bar: sync state and problems, plus where the open note stands (synced, not yet synced, refused, can't be synced where it is).

## Install

**From Obsidian:** *Settings → Community plugins → Browse*, search for **BookStack Sync**, install, enable.

**Manually:** from the [latest release](../../releases/latest), download `main.js`, `manifest.json` and `styles.css` into `<vault>/.obsidian/plugins/bookstack-sync/`, then enable the plugin in *Settings → Community plugins*.

## Setup

1. In BookStack, create an API token (*your profile → API Tokens*). The user needs the **Access system API** permission; admin rights are not required.
2. In the plugin settings, enter the BookStack URL and the token, choose the sync direction and the shelves to sync.
3. Run **Sync now** (command palette or status bar).

Full documentation: <https://dev.web.wr0ng.name/wrongname/obsidian-bookstack-sync#readme>

## Network use and privacy

- The plugin connects **only to the BookStack server you configure**, with the API token you provide.
- No telemetry, analytics, ads or third-party services. No account other than your own BookStack.
- The token is stored in the plugin's settings file in your vault, like every Obsidian plugin setting. It is never logged.

## License

[MIT](LICENSE)
