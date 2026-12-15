# Risk register

What can plausibly go wrong for a user, how bad it would be, how likely it is, and which tests
show it is handled. Tests are chosen from this list, highest score first — not from coverage
percentages.

**Impact** (what the user loses)
- 5 — content lost for good (no trash, no revision, no File recovery)
- 4 — content deleted or overwritten, recoverable only by hand (recycle bin, revisions, File recovery)
- 3 — the two sides silently differ, or links/images break
- 2 — syncing stops or repeats until the user acts; misleading report
- 1 — noise, cosmetic

**Likelihood** — 5 everyday · 4 weekly for many users · 3 occasional · 2 rare setup or timing · 1 exotic

**Score** = impact × likelihood. Tests: U unit, I integration (real BookStack), E e2e (real
Obsidian, desktop + phone), X upgrade check. ✅ covered · ⚠ partly · ❌ not yet.

## Editing and conflicts

| # | Situation | I | L | Score | Tests |
|---|---|---|---|---|---|
| C1 | The same note edited in Obsidian and in BookStack between two syncs | 4 | 4 | 16 | ✅ I basic, plugin-decisions · E dialogs, review |
| C2 | Typing in a note while a sync downloads it (or its images) | 5 | 3 | 15 | ✅ I review-hardening · E risks (typing in the open editor during a slow download) |
| C3 | A colleague saves the page in BookStack while the sync is sending the note (between its check and its update) | 4 | 2 | 8 | ✅ I devices — **was a bug** (overwritten), fixed: checked just before sending |
| C4 | A conflict dialog left open while either side changes | 4 | 3 | 12 | ✅ I plugin-decisions, review-hardening · E review |
| C5 | Only properties BookStack never sees edited (aliases, cssclasses) | 2 | 5 | 10 | ✅ I tags-properties |
| C6 | Links rewritten by Obsidian after a rename (by the user or the sync) | 3 | 4 | 12 | ✅ I review-complete, review-matrix · E review, roles |

## Deletions and moves

| # | Situation | I | L | Score | Tests |
|---|---|---|---|---|---|
| D1 | A folder (book, chapter, shelf) deleted by mistake | 4 | 3 | 12 | ✅ I deletion, plugin-decisions · E dialogs |
| D2 | A note deleted on one side, edited on the other | 4 | 3 | 12 | ✅ I deletion |
| D3 | Second device with Obsidian Sync: the plugin's sync data arrives before (some of) the notes → the notes look deleted | 4 | 3 | 12 | ✅ I devices, plugin · E risks — **was a bug** (pages deleted without asking), fixed: each device keeps its own sync data |
| D4 | The sync folder renamed or missing (other program, partial sync) | 4 | 2 | 8 | ✅ I plugin-sync-folder, sync-folder |
| D5 | A note moved out of the synced shelves (rule: leaves BookStack) | 3 | 3 | 9 | ✅ I sync-folder, review-matrix · E review, roles, locations (from and to a shelf placed elsewhere) |
| D6 | Moves and renames done outside Obsidian (file manager, git) | 3 | 3 | 9 | ✅ I structure, review-complete |
| D7 | A note deleted, another with the same text created later (templates) | 3 | 3 | 9 | ✅ I review-complete, review-matrix · E review |
| D8 | Container deleted while its contents were moved elsewhere | 4 | 2 | 8 | ✅ I container-deletions |
| D9 | A shelf folder moved or renamed in the file explorer (or a folder holding it, or the sync folder at the same time) taken for a deleted shelf | 4 | 3 | 12 | ✅ U rooted-vault · E locations (followed: nothing changes in BookStack; after a restart too) |
| D13 | Notes in a shelf placed elsewhere: created, edited (also Live mode), deleted, moved to another shelf, the whole shelf folder deleted (must ask) | 4 | 3 | 12 | ✅ I locations · E locations |
| D10 | A shelf placed outside the sync folder, its location missing (settings from another device, renamed outside Obsidian) → its notes look deleted | 4 | 2 | 8 | ✅ U rooted-vault (stops mid-sync) · E locations (paused, said) |
| D11 | A shelf folder moved inside another shelf's folder: whose notes are they? | 4 | 2 | 8 | ✅ U rooted-vault · E locations (refused in the settings; paused, said; moved back: nothing deleted) |
| D12 | A folder in the sync folder named like a shelf placed elsewhere taken for that shelf | 3 | 2 | 6 | ✅ U rooted-vault · I locations (never synced, never deleted) |

## Several devices and settings

| # | Situation | I | L | Score | Tests |
|---|---|---|---|---|---|
| M1 | Two devices sync the same shelves (notes also copied by Obsidian Sync): no duplicate pages, no lost edit | 4 | 3 | 12 | ✅ I devices (two vaults: created, edited on one or both, copied before or after syncing) |
| M2 | Settings changed on another device (data.json synced) | 2 | 3 | 6 | ✅ I plugin · E review |
| M3 | Token secret missing on a device | 2 | 3 | 6 | ✅ I plugin · E settings |
| M4 | Direction changed between syncs | 3 | 2 | 6 | ✅ I review-complete |
| M5 | Sync data lost or reset (reinstall, *Reset sync state*) | 3 | 2 | 6 | ✅ I edge, review-complete, review-matrix |
| M6 | Sync data file corrupted (crash while writing) | 3 | 1 | 3 | ✅ I (re-pair by path) · E risks (backed up, said, re-paired: nothing duplicated or deleted) |

## Connection and BookStack

| # | Situation | I | L | Score | Tests |
|---|---|---|---|---|---|
| N1 | Connection lost in the middle of a sync (phone, sleep, Wi-Fi change) at any step: creating pages, uploading files, renaming | 3 | 4 | 12 | ✅ U retry rules · I pending first push · E risks (cut at 5 points) — **was a bug** (an unused image left and uploaded again), fixed |
| N2 | BookStack errors (500, 502, timeout) on some requests | 3 | 3 | 9 | ✅ U · E risks (502 at 5 points) |
| N3 | Token revoked or expired | 2 | 2 | 4 | ✅ U · E settings |
| N4 | Permissions of the user changed or limited | 3 | 3 | 9 | ✅ I permissions-matrix, permissions-edge, review-matrix · E roles, ui |
| N5 | Rate limit (429) | 2 | 2 | 4 | ✅ U |

## Content fidelity

| # | Situation | I | L | Score | Tests |
|---|---|---|---|---|---|
| F1 | Pages written with BookStack's visual (WYSIWYG) editor, never edited in Obsidian: never re-sent (re-sending converts them to Markdown) | 4 | 4 | 16 | ✅ I downloads · E risks |
| F2 | Real notes with everything Obsidian users write (callouts, tables, tasks, footnotes, math, comments, HTML, block refs, embeds, many property types) round-trip unchanged | 4 | 4 | 16 | ✅ U parsing · I links, tags-properties · E names, tags, risks (the "everything" note both ways) |
| F3 | Names with special characters (& # % [ ] ( ) : ? accents emoji) | 3 | 4 | 12 | ✅ I hash-names, review-matrix · E names, review |
| F4 | Images and attachments (pasted "image.png" in many notes, shared, large, resized by BookStack) | 3 | 4 | 12 | ✅ I assets, downloads, review-consistency |
| F5 | Tags (inline, properties, BookStack name/value) | 3 | 4 | 12 | ✅ U · I tags-properties · E tags |
| F6 | Links between notes (headings, aliases, embeds, page includes) | 3 | 4 | 12 | ✅ U · I links · E names |

## Plugin lifecycle

| # | Situation | I | L | Score | Tests |
|---|---|---|---|---|---|
| L1 | Obsidian closed or plugin updated during a sync | 3 | 3 | 9 | ✅ I plugin · E review (disable mid-sync) |
| L2 | Upgrade from the previous release | 4 | 5 | 20 | ✅ X upgrade check (CI) · I upgrade paths |
| L3 | Disk full / sync data cannot be saved | 3 | 1 | 3 | ✅ I plugin |

## Open

None: every risk above has its tests. New situations (a report, a new feature) are added here with their score before their tests are written.
