/**
 * Headless two-way sync engine between a vault (VaultAdapter) and BookStack.
 *
 * Layout mapping (relative to the vault root):
 *   <Shelf>/                         bookshelf   (top-level folder listed in the sync targets)
 *   <Shelf>/<Book>/                  book
 *   <Shelf>/<Book>/<Page>.md         page in a book
 *   <Shelf>/<Book>/<Chapter>/        chapter
 *   <Shelf>/<Book>/<Chapter>/<P>.md  page in a chapter
 * Anything else (non-markdown files, notes directly in a shelf, deeper nesting) is ignored.
 *
 * One run = snapshot both sides, then reconcile in phases:
 *   1. apply queued vault renames, detect moves done outside Obsidian
 *   2. linked items: structure (rename/move) + content, top-down
 *   3. planned deletions (bottom-up safety: guarded, confirm above threshold)
 *   4. unlinked remote items: pair with an existing local item by path, else create locally
 *   5. unlinked local items: create remotely
 *   6. structure changes that waited for a parent created in 4/5
 *
 * Every mutation is followed by a state checkpoint so an interrupted run can resume
 * without duplicates (unlinked pairs are re-paired by path and content).
 */
import { ApiPageDetail, ApiTag, BookStackClient, BookStackError, pageRev, PageContent } from "./bookstack-api";
import { findNoteLinks, LinkDep, linksToLocal, linksToRemote, PageHeading, pageHeadings, ResolvedTarget, ToRemoteResult } from "./links";
import {
	AssetRecord,
	assetKind,
	base64ToBytes,
	findAssetRefs,
	findRemoteAssetRefs,
	hashBytes,
	imagePathOf,
	fileToken,
	isMarkdownToken,
	isMarker,
	RemoteAssetRef,
	remoteToken,
	toLocalMarkdown,
	toRemoteMarkdown,
} from "./assets";
import {
	exactTagKey,
	hashText,
	isRecordedRemote,
	noteTags,
	parseNote,
	rememberTags,
	noteIdOf,
	remoteIdentity,
	renderNote,
	sameContent,
	visibleHash,
	withNoteId,
} from "./content";
import { Logger, silentLogger } from "./logger";
import {
	basename,
	depth,
	dirname,
	isMarkdown,
	ignoreMatcher,
	isSameOrUnder,
	joinPath,
	legacySanitizeName,
	rebase,
	remoteNameFor,
	remoteNameOf,
	sanitizeName,
	stripMd,
	uniquePath,
} from "./names";
import { Entry, ItemType, keyOf, LEGACY_NAME, RefusalOp, StateStore, TYPE_ORDER } from "./state";
import { VaultAdapter, VaultEntry } from "./vault";

export type Direction = "pull" | "push" | "both";
export type Resolution = "local" | "remote" | "skip";

export interface Conflict {
	path: string;
	type: ItemType;
	reason: "both-modified" | "first-sync";
	localText: string;
	remoteText: string;
}

export interface PlannedDeletion {
	side: "local" | "remote";
	type: ItemType;
	path: string;
	/** Items removed including descendants. */
	count: number;
}

export interface SyncReport {
	pushed: number;
	pulled: number;
	createdLocal: number;
	createdRemote: number;
	renamedOrMoved: number;
	deletedLocal: number;
	deletedRemote: number;
	linked: number;
	/** Actions BookStack refused (no permission), with what was done instead. */
	refused: { path: string; op: RefusalOp | "delete"; message: string; held?: boolean }[];
	/** Notes that cannot be synced where they are (wrong depth, parent not in BookStack…). */
	notSynced: { path: string; reason: string }[];
	/** Images/attachments downloaded from BookStack into the vault. */
	downloaded: number;
	/** Links to downloaded files rewritten in a form Obsidian can follow (written wrongly before). */
	repairedLinks: number;
	/** Notes/folders renamed once so Obsidian can link to them ("#" in the name). */
	renamedForLinks: number;
	/** Notes that got their `bookstack` ID property (setting "Keep the BookStack ID in each note"). */
	idsWritten: number;
	/** Selected shelves that exist neither in the vault nor in BookStack any more: to drop from the selection. */
	goneTargets: string[];
	conflicts: number;
	skippedDeletions: number;
	warnings: string[];
	errors: { path: string; message: string }[];
}

export interface EngineOptions {
	api: BookStackClient;
	vault: VaultAdapter;
	state: StateStore;
	/**
	 * Setting "Keep the BookStack ID in each note": every synced note carries `bookstack: page/<id>`,
	 * which recognises it for certain when the sync data is lost or it was moved outside Obsidian
	 * and edited; a copy (same ID) becomes a new page.
	 */
	idProperty?: boolean;
	/** Top-level vault folders that mirror BookStack shelves. */
	targets: string[];
	direction: Direction;
	resolveConflict: (c: Conflict) => Promise<Resolution>;
	/** Retry actions BookStack refused before even if nothing changed (manual "Sync now"). */
	retryRefused?: boolean;
	/** Every deletion needs confirmation this run (e.g. first sync after the sync folder changed). */
	confirmAllDeletions?: boolean;
	/** Called when the run would delete more than `deletionGuard` items. */
	confirmDeletions: (plan: PlannedDeletion[], total: number) => Promise<boolean>;
	deletionGuard: number;
	/** Persist state (called after mutations). */
	persist: () => Promise<void>;
	/** Largest BookStack image/attachment downloaded into the vault on pull (0 = never download). */
	maxDownloadBytes?: number;
	/** File/folder names to skip entirely (`*`/`?` wildcards), e.g. "*.excalidraw.md". */
	ignore?: string[];
	/** A shelf was renamed remotely and its target folder renamed locally. */
	onTargetRenamed?: (from: string, to: string) => void;
	/** True once the run must stop (the plugin is being unloaded): checked before each item. */
	isCancelled?: () => boolean;
	logger?: Logger;
	now?: () => number;
}

type Role = ItemType | "unsupported-note" | "unsupported-folder";

interface LocalNode extends VaultEntry {
	role: Role;
}

interface RemoteNode {
	key: string;
	type: ItemType;
	id: number;
	name: string;
	parent?: string;
	/** pages only */
	rev?: string;
	updatedAt: string;
}

const LEGACY_TOLERANCE_MS = 2000;

function emptyReport(): SyncReport {
	return {
		pushed: 0,
		pulled: 0,
		createdLocal: 0,
		createdRemote: 0,
		renamedOrMoved: 0,
		deletedLocal: 0,
		deletedRemote: 0,
		linked: 0,
		refused: [],
		notSynced: [],
		downloaded: 0,
		repairedLinks: 0,
		renamedForLinks: 0,
		idsWritten: 0,
		goneTargets: [],
		conflicts: 0,
		skippedDeletions: 0,
		warnings: [],
		errors: [],
	};
}

const REFUSAL_MESSAGES: Record<RefusalOp, string> = {
	update:
		"BookStack refused to save your changes (no edit permission on this page). Your local version is kept, unsynced. If this account is read-only, set the sync direction to Pull.",
	"create-page": "BookStack refused to create this page (no permission to create pages in this book/chapter). The note stays local only.",
	"create-chapter": "BookStack refused to create this chapter (no permission to create chapters in this book). The folder stays local only.",
	"create-book": "BookStack refused to create this book (no permission to create books). The folder stays local only.",
	"create-shelf": "BookStack refused to create this shelf (no permission to create shelves). The folder stays local only.",
	"shelve-book":
		"BookStack refused to add this book to its shelf (no permission to edit the shelf). Nothing was left in BookStack; the folder stays local only.",
	rename: "BookStack refused to rename it (no edit permission). It keeps its local name; BookStack keeps the old one.",
	move: "BookStack refused to move it (moving needs edit and delete permission on it, and create permission where it goes). It stays where you put it locally; BookStack keeps the old place.",
};

/** Errors that must stop the run: auth/network/config API errors, sync folder gone, … */
/** The run was stopped from outside (plugin unloaded): nothing more is done. */
export class SyncCancelled extends Error {
	readonly fatal = true;
	constructor() {
		super("sync stopped: the plugin is being unloaded");
	}
}

function isFatal(e: unknown): boolean {
	return (e as { fatal?: boolean } | null)?.fatal === true;
}

export function roleOf(path: string, kind: "file" | "folder"): Role | null {
	const d = depth(path);
	if (basename(path).startsWith(".")) return null;
	if (kind === "folder") {
		if (d === 1) return "bookshelf";
		if (d === 2) return "book";
		if (d === 3) return "chapter";
		return "unsupported-folder";
	}
	if (!isMarkdown(path)) return null;
	if (d === 3 || d === 4) return "page";
	return "unsupported-note";
}

const expectedKind = (t: ItemType): "file" | "folder" => (t === "page" ? "file" : "folder");
const extOf = (t: ItemType): string => (t === "page" ? ".md" : "");
const localNameOf = (path: string): string => stripMd(basename(path));

export class SyncEngine {
	private readonly api: BookStackClient;
	private readonly vault: VaultAdapter;
	private readonly state: StateStore;
	private readonly log: Logger;
	private readonly opts: EngineOptions;
	private readonly targets: Set<string>;

	private report = emptyReport();
	private local = new Map<string, LocalNode>();
	private localLower = new Map<string, string>();
	private remote = new Map<string, RemoteNode>();
	/** Every key listed by the API, in scope or not. */
	private remoteAll = new Set<string>();
	private remoteChildren = new Map<string, RemoteNode[]>();
	/** book id → ids of synced shelves holding it */
	private bookShelves = new Map<number, number[]>();
	private textCache = new Map<string, string>();
	/** BookStack's own address (APP_URL): its editor writes links with it ("" = unknown); asked once, if needed */
	private appUrl: string | undefined;
	/** "<book slug>/<page slug>" → page id */
	private pageSlugs = new Map<string, number>();
	/** headings (with BookStack anchors) of pages, as BookStack has them now */
	private headingsCache = new Map<number, PageHeading[]>();
	/** Paths excluded from creation this run (pending deletion, skipped conflict, dormant). */
	private blocked = new Set<string>();
	private deletions: { entry: Entry; side: "local" | "remote"; extraRemote: Entry[] }[] = [];
	private deferred: Entry[] = [];
	private lastPersist = 0;

	constructor(opts: EngineOptions) {
		this.opts = opts;
		this.api = opts.api;
		this.vault = opts.vault;
		this.state = opts.state;
		this.log = opts.logger ?? silentLogger;
		this.targets = new Set(opts.targets.map((t) => t.replace(/^\/+|\/+$/g, "")).filter((t) => t && !t.includes("/")));
	}

	private get canPush(): boolean {
		return this.opts.direction !== "pull";
	}
	private get canPull(): boolean {
		return this.opts.direction !== "push";
	}

	// =================================================================== run

	async run(): Promise<SyncReport> {
		this.report = emptyReport();
		if (this.targets.size === 0) {
			this.report.warnings.push("No sync targets selected — nothing to do.");
			return this.report;
		}
		try {
			this.stopIfCancelled();
			await this.finishPendingRenames();
			this.state.applyHints();
			this.stopIfCancelled();
			await this.repairFileLinks();
			this.stopIfCancelled();
			await this.snapshotLocal();
			// absorb renames that happened while we were listing
			if (this.state.applyHints() > 0) await this.snapshotLocal();
			// reported once, from the final snapshot
			for (const path of this.unsupportedNotes) {
				this.report.warnings.push(`${path}: notes must be at Shelf/Book/Note.md or Shelf/Book/Chapter/Note.md — not synced`);
				this.report.notSynced.push({
					path,
					reason: "BookStack pages must be inside a book: Shelf/Book/Note.md or Shelf/Book/Chapter/Note.md",
				});
			}
			this.stopIfCancelled();
			await this.snapshotRemote();

			this.initLegacyEntries();
			this.stopIfCancelled();
			await this.detectLocalMoves();
			this.state.clearSeen();
			this.stopIfCancelled();
			await this.removeOrphans(); // left by a sync that lost its connection

			for (const e of this.sortedEntries()) await this.reconcileEntry(e);
			this.stopIfCancelled();
			await this.executeDeletions();
			this.stopIfCancelled();
			await this.createFromRemote();
			this.stopIfCancelled();
			await this.createFromLocal();
			for (const e of this.deferred) await this.guarded(e.path, () => this.retryDeferred(e));
			this.stopIfCancelled();
			await this.retryPostponedDeletions();
			// once everything is paired and created: names with "#" renamed to the linkable "＃"
			this.stopIfCancelled();
			await this.renameForLinks();
			this.stopIfCancelled();
			await this.relink();
			this.stopIfCancelled();
			await this.stampIds();
			this.stopIfCancelled();
			await this.findGoneTargets();
			this.pruneRefusals();

			if (this.restoredNotHere > 0) {
				this.report.warnings.push(
					`${this.restoredNotHere} item(s) missing in this vault were downloaded again, not deleted: the sync data came from another device (Obsidian Sync may still be copying notes). Delete them again if you meant to.`,
				);
			}
			// a sync completed on this device: from now on its sync data is this device's own
			if (this.state.fromAnotherDevice) {
				this.state.fromAnotherDevice = false;
				this.state.dirty = true;
			}
			if (this.report.errors.length === 0) this.state.lastSuccess = new Date(this.now()).toISOString();
		} finally {
			await this.checkpoint(true);
		}
		return this.report;
	}

	private now(): number {
		return this.opts.now ? this.opts.now() : Date.now();
	}

	private async checkpoint(force = false): Promise<void> {
		if (!this.state.dirty) return;
		if (!force && this.now() - this.lastPersist < 1500) return;
		await this.opts.persist();
		this.state.dirty = false;
		this.lastPersist = this.now();
	}

	/** A refusal recorded for this exact item state, not to be retried now (reported as held). */
	private held(op: RefusalOp, path: string, sig: string): boolean {
		const prev = this.state.getRefusal(op, path);
		if (prev && prev.sig === sig && !this.opts.retryRefused) {
			this.report.refused.push({ path, op, message: prev.message, held: true });
			return true;
		}
		return false;
	}

	/**
	 * Run a BookStack write that the token's user may not be allowed to do. A refusal (403) is
	 * not an error of the sync: it is recorded and reported, and — unless the item changed or
	 * this is a manual sync — not retried, so background syncs do not hammer BookStack.
	 */
	private async attempt<T>(op: RefusalOp, path: string, sig: string, fn: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
		if (this.held(op, path, sig)) return { ok: false };
		const prev = this.state.getRefusal(op, path);
		try {
			const value = await fn();
			if (prev) this.state.clearRefusal(op, path);
			return { ok: true, value };
		} catch (e) {
			if (!(e instanceof BookStackError && e.kind === "forbidden")) throw e;
			const message = REFUSAL_MESSAGES[op];
			this.state.setRefusal({ op, path, sig, message, at: new Date(this.now()).toISOString() });
			this.report.refused.push({ path, op, message });
			this.log.warn(`${path}: ${message}`);
			return { ok: false };
		}
	}

	/**
	 * Forget refusals that no longer apply: the item is gone, or what was refused has since
	 * happened anyway (done in BookStack, reverted locally, pulled over…). Otherwise the note
	 * would keep showing "refused" forever.
	 */
	private pruneRefusals(): void {
		for (const r of Array.from(this.state.refusals.values())) {
			const e = this.state.getByPath(r.path);
			let stale: boolean;
			if (!this.inTargets(r.path) || !this.local.has(r.path)) stale = true;
			else if (r.op === "create-page" || r.op === "create-chapter" || r.op === "create-book" || r.op === "create-shelf")
				stale = !!e;
			else if (!e) stale = r.op !== "shelve-book";
			// an update is settled once the note is back to its synced text (reverted, pulled over) —
			// unless that very text was what got refused (a push for a changed file or link target,
			// the text itself unchanged): that stays refused until the note changes, or "Sync now"
			else if (r.op === "update") stale = e.mtime !== undefined && this.local.get(r.path)!.mtime === e.mtime && r.sig !== e.hash;
			else if (r.op === "rename") stale = localNameOf(e.syncedPath) === localNameOf(e.path);
			else if (r.op === "move") {
				const lp = this.parentEntryOfPath(e.path);
				stale = (lp ? keyOf(lp.type, lp.id) : lp) === e.parent;
			} else stale = !e.pendingShelf; // shelve-book
			if (stale) this.state.clearRefusal(r.op, r.path);
		}
	}

	/** The shelving refusal for a book that exists in BookStack anyway: say exactly that. */
	private reportUnshelved(path: string, name: string): void {
		const message = `BookStack refused to add this book to its shelf, and it could not be removed again: the book "${name}" exists in BookStack outside any shelf. Put it on the shelf or delete it there.`;
		const ref = this.state.getRefusal("shelve-book", path);
		if (ref && ref.message !== message) this.state.setRefusal({ ...ref, message });
		const last = this.report.refused.filter((x) => x.path === path && x.op === "shelve-book").pop();
		if (last) last.message = message;
	}

	/** Run one item operation; record non-fatal errors and continue, rethrow fatal ones. */
	private stopIfCancelled(): void {
		if (this.opts.isCancelled?.()) throw new SyncCancelled();
	}

	private async guarded(path: string, fn: () => Promise<void>): Promise<void> {
		this.stopIfCancelled();
		try {
			await fn();
		} catch (e) {
			// fatal = continuing is pointless or unsafe (auth/network errors, sync folder gone…)
			if (isFatal(e)) throw e;
			const message = e instanceof Error ? e.message : String(e);
			if (e instanceof BookStackError && e.kind === "not_found") {
				this.report.warnings.push(`${path}: remote item vanished during sync, will retry next run`);
			} else {
				this.report.errors.push({ path, message });
			}
			this.log.error(`sync failed for ${path}: ${message}`);
		}
		await this.checkpoint();
	}

	// ============================================================= snapshots

	private inTargets(path: string): boolean {
		const top = path.split("/")[0];
		return this.targets.has(top);
	}

	private async snapshotLocal(): Promise<void> {
		this.local.clear();
		this.localLower.clear();
		this.textCache.clear();
		this.unsupportedNotes = [];
		this.existingLower.clear();
		const candidates: LocalNode[] = [];
		for (const t of this.targets) {
			for (const v of await this.vault.list(t)) {
				this.existingLower.add(v.path.toLowerCase()); // every name on disk is taken, synced or not
				const role = roleOf(v.path, v.kind);
				if (role === null) continue;
				// skip anything below a hidden folder, and user-ignored names
				if (v.path.split("/").some((s) => s.startsWith(".") || this.ignored(s))) continue;
				candidates.push({ ...v, role });
			}
		}
		// Folders become books/chapters only if they hold notes: attachment folders
		// (images only) are never turned into BookStack items. Linked folders and the
		// shelf (target) folders themselves are always kept.
		const withNotes = new Set<string>();
		for (const n of candidates) {
			if (n.role !== "page") continue; // only syncable notes qualify a folder
			for (let d = dirname(n.path); d !== ""; d = dirname(d)) withNotes.add(d);
		}
		for (const n of candidates) {
			const keep =
				n.kind === "file" || n.role === "bookshelf" || withNotes.has(n.path) || this.state.getByPath(n.path) !== undefined;
			if (!keep) continue;
			this.local.set(n.path, n);
			this.localLower.set(n.path.toLowerCase(), n.path);
			if (n.role === "unsupported-note") this.unsupportedNotes.push(n.path);
		}
	}

	private unsupportedNotes: string[] = [];

	private ignoredName: ((name: string) => boolean) | null = null;

	/** Name-level match against the ignore list (shared rule: names.ts ignoreMatcher). */
	private ignored(name: string): boolean {
		this.ignoredName ??= ignoreMatcher(this.opts.ignore ?? []);
		return this.ignoredName(name);
	}

	private async snapshotRemote(): Promise<void> {
		this.remote.clear();
		this.remoteAll.clear();
		this.remoteChildren.clear();
		const [shelves, books, chapters, pages] = [
			await this.api.listShelves(),
			await this.api.listBooks(),
			await this.api.listChapters(),
			await this.api.listPages(),
		];
		for (const s of shelves) this.remoteAll.add(keyOf("bookshelf", s.id));
		for (const b of books) this.remoteAll.add(keyOf("book", b.id));
		for (const c of chapters) this.remoteAll.add(keyOf("chapter", c.id));
		for (const p of pages) this.remoteAll.add(keyOf("page", p.id));
		// /books/<book>/page/<page> links written in BookStack
		for (const p of pages) if (p.slug && p.book_slug) this.pageSlugs.set(`${p.book_slug}/${p.slug}`, p.id);

		// Shelves in scope: linked to an entry inside a target, or named like a target.
		// Linked shelves claim their folder first, so another shelf renamed to the same
		// name can never take over (and freeze) an already-synced folder.
		const linkedFolder = (id: number): string | undefined => {
			const e = this.state.get(keyOf("bookshelf", id));
			return e && this.inTargets(e.path) ? e.path : undefined;
		};
		const byName = new Map<string, number>();
		const scoped: typeof shelves = [];
		const ordered = [...shelves].sort(
			(a, b) => Number(linkedFolder(b.id) !== undefined) - Number(linkedFolder(a.id) !== undefined) || a.id - b.id,
		);
		for (const s of ordered) {
			const linked = linkedFolder(s.id);
			// a shelf selected under the folder name earlier versions gave it ("#" kept) is the same shelf
			const folderName = this.targets.has(sanitizeName(s.name))
				? sanitizeName(s.name)
				: this.targets.has(legacySanitizeName(s.name))
					? legacySanitizeName(s.name)
					: undefined;
			if (linked === undefined && folderName === undefined) continue;
			const local = linked ?? folderName!;
			if (byName.has(local.toLowerCase())) {
				this.report.warnings.push(
					`Several BookStack shelves map to folder "${local}" — only shelf #${byName.get(local.toLowerCase())} is synced`,
				);
				continue;
			}
			byName.set(local.toLowerCase(), s.id);
			scoped.push(s);
		}
		const scopedIds = new Set(scoped.map((s) => s.id));

		const bookShelves = new Map<number, number[]>();
		for (const s of scoped) {
			const detail = await this.api.getShelf(s.id);
			this.addRemote({ key: keyOf("bookshelf", s.id), type: "bookshelf", id: s.id, name: s.name, updatedAt: s.updated_at });
			for (const b of detail.books ?? []) {
				const list = bookShelves.get(b.id) ?? [];
				list.push(s.id);
				bookShelves.set(b.id, list);
			}
		}

		this.bookShelves = bookShelves;
		for (const b of books) {
			const entry = this.state.get(keyOf("book", b.id));
			let candidates = bookShelves.get(b.id);
			if ((!candidates || candidates.length === 0) && entry?.pendingShelf && entry.parent) {
				// created by us, but adding it to its shelf did not complete: finish it this run
				const shelfId = Number(entry.parent.slice("bookshelf:".length));
				if (scopedIds.has(shelfId)) candidates = [shelfId];
			}
			if (!candidates || candidates.length === 0) continue;
			const current = entry?.parent && candidates.map((id) => keyOf("bookshelf", id)).includes(entry.parent) ? entry.parent : undefined;
			const shelfKey = current ?? keyOf("bookshelf", Math.min(...candidates));
			if (candidates.length > 1) {
				this.report.warnings.push(`Book "${b.name}" is on several synced shelves; it is synced under ${shelfKey} only`);
			}
			this.addRemote({ key: keyOf("book", b.id), type: "book", id: b.id, name: b.name, parent: shelfKey, updatedAt: b.updated_at });
		}
		for (const c of chapters) {
			const parent = keyOf("book", c.book_id);
			if (!this.remote.has(parent)) continue;
			this.addRemote({ key: keyOf("chapter", c.id), type: "chapter", id: c.id, name: c.name, parent, updatedAt: c.updated_at });
		}
		for (const p of pages) {
			const parent = p.chapter_id ? keyOf("chapter", p.chapter_id) : keyOf("book", p.book_id);
			if (!this.remote.has(parent)) continue;
			this.addRemote({
				key: keyOf("page", p.id),
				type: "page",
				id: p.id,
				name: p.name,
				parent,
				rev: pageRev(p),
				updatedAt: p.updated_at,
			});
		}
	}

	private addRemote(n: RemoteNode): void {
		this.remote.set(n.key, n);
		if (n.parent) {
			const list = this.remoteChildren.get(n.parent) ?? [];
			list.push(n);
			this.remoteChildren.set(n.parent, list);
		}
	}

	private untrackRemoteTree(key: string): void {
		for (const n of this.remoteDescendants(key)) this.remote.delete(n.key);
		this.remote.delete(key);
	}

	private remoteDescendants(key: string): RemoteNode[] {
		const out: RemoteNode[] = [];
		const stack = [...(this.remoteChildren.get(key) ?? [])];
		while (stack.length) {
			const n = stack.pop()!;
			out.push(n);
			stack.push(...(this.remoteChildren.get(n.key) ?? []));
		}
		return out;
	}

	// ========================================================= local helpers

	private localFor(e: Entry): LocalNode | undefined {
		const n = this.local.get(e.path);
		return n && n.kind === expectedKind(e.type) ? n : undefined;
	}

	/**
	 * Every path listed on disk at the start of the run (lower case), including what the sync
	 * leaves aside (folders without notes, hidden or ignored names): a rename must never land on one.
	 */
	private readonly existingLower = new Set<string>();

	private takenLower(lowerPath: string): boolean {
		return (
			this.localLower.has(lowerPath) ||
			this.existingLower.has(lowerPath) ||
			this.state.all().some((e) => e.path.toLowerCase() === lowerPath)
		);
	}

	/** A note that may have gone since the listing (deleted meanwhile): null instead of an error. */
	private async readIfThere(path: string): Promise<string | null> {
		try {
			return await this.readText(path);
		} catch (e) {
			if ((await this.vault.stat(path))?.kind === "file") throw e; // there, but unreadable: a real error
			return null;
		}
	}

	private async readText(path: string): Promise<string> {
		const cached = this.textCache.get(path);
		if (cached !== undefined) return cached;
		const t = await this.vault.read(path);
		this.textCache.set(path, t);
		return t;
	}

	private trackLocal(path: string, kind: "file" | "folder", mtime: number): void {
		this.existingLower.add(path.toLowerCase());
		const role = roleOf(path, kind);
		if (role === null) return;
		this.local.set(path, { path, kind, mtime, role });
		this.localLower.set(path.toLowerCase(), path);
	}

	private untrackLocalTree(path: string): void {
		for (const p of Array.from(this.local.keys())) {
			if (isSameOrUnder(p, path)) {
				this.local.delete(p);
				this.localLower.delete(p.toLowerCase());
				this.textCache.delete(p);
			}
		}
	}

	/** Mirror an on-disk move of `from` → `to` in the snapshot and state. */
	private relocateTracked(from: string, to: string): void {
		const moved: LocalNode[] = [];
		for (const [p, n] of Array.from(this.local.entries())) {
			const np = rebase(p, from, to);
			if (np === null) continue;
			this.local.delete(p);
			this.localLower.delete(p.toLowerCase());
			const t = this.textCache.get(p);
			this.textCache.delete(p);
			if (t !== undefined) this.textCache.set(np, t);
			moved.push({ ...n, path: np });
		}
		for (const p of Array.from(this.existingLower)) {
			const np = rebase(p, from.toLowerCase(), to.toLowerCase());
			if (np === null) continue;
			this.existingLower.delete(p);
			this.existingLower.add(np);
		}
		for (const n of moved) {
			const role = roleOf(n.path, n.kind);
			if (role === null) continue;
			this.local.set(n.path, { ...n, role });
			this.localLower.set(n.path.toLowerCase(), n.path);
		}
		this.state.relocate(from, to);
		this.state.relocateSynced(from, to);
		// embedded files stored inside a folder we just moved move with it
		this.state.relocateAssets(from, to);
	}

	private async renameOnDisk(from: string, to: string): Promise<void> {
		if (from === to) return;
		if (from.toLowerCase() === to.toLowerCase()) {
			// Case-only rename: through a temporary name for case-insensitive file systems.
			// Recorded first, so a run stopped between the two steps is completed by the next one.
			const tmp = `${to}.bsync-tmp-${this.now()}`;
			const entry = this.state.getByPath(from);
			if (entry) {
				entry.pendingRename = { tmp, to };
				this.state.dirty = true;
				await this.checkpoint(true);
			}
			await this.vault.rename(from, tmp);
			await this.vault.rename(tmp, to);
			if (entry) delete entry.pendingRename;
		} else {
			await this.vault.rename(from, to);
		}
		this.relocateTracked(from, to);
		this.report.renamedOrMoved++;
	}

	/** Complete case-only renames that a previous run started but could not finish. */
	private async finishPendingRenames(): Promise<void> {
		for (const e of this.state.all()) {
			const p = e.pendingRename;
			if (!p) continue;
			const from = e.path;
			let to = p.to;
			if ((await this.vault.stat(p.tmp)) !== null) {
				// stopped between the two steps: the item is under the temporary name. It goes to the
				// new name — or back to its old one if a file has taken the new name meanwhile (a
				// case-sensitive disk can hold both): never is the entry moved onto another file
				const free = async (x: string) => (await this.vault.stat(x)) === null;
				const dest = (await free(p.to)) ? p.to : (await free(from)) ? from : null;
				if (dest === null) {
					this.report.warnings.push(
						`${from}: an interrupted rename left it as "${p.tmp}", and both "${p.to}" and "${from}" are taken now: rename it by hand`,
					);
					// its note is under the temporary name: what is at its old name now is another
					// file — never synced as this item (nor taken for deleted) until it is resolved
					this.blocked.add(from);
					continue;
				}
				try {
					await this.vault.rename(p.tmp, dest);
				} catch (err) {
					if (isFatal(err)) throw err;
					this.report.warnings.push(`${from}: could not finish an interrupted rename (${(err as Error).message}); will retry`);
					this.blocked.add(from); // its note is still under the temporary name: not deleted, retried next sync
					continue;
				}
				to = dest;
			} else if ((await this.vault.stat(p.to)) === null) {
				to = from; // neither step happened (or the item was moved meanwhile): nothing to finish
			}
			if (from !== to) {
				this.state.relocate(from, to);
				this.state.relocateSynced(from, to);
				this.state.relocateAssets(from, to);
				if (e.type === "bookshelf" && this.targets.has(from)) {
					// a shelf folder: the selection follows it (else it would look gone, and be dropped)
					this.targets.delete(from);
					this.targets.add(to);
					this.opts.onTargetRenamed?.(from, to);
				}
			}
			delete e.pendingRename;
			this.state.dirty = true;
			this.log.info(`completed interrupted rename ${from} → ${to}`);
		}
	}

	private parentEntryOfPath(path: string): Entry | undefined | null {
		const dir = dirname(path);
		if (dir === "") return undefined; // shelf level
		return this.state.getByPath(dir) ?? null; // null = parent folder not linked
	}

	private sortedEntries(): Entry[] {
		return this.state
			.all()
			.sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
	}

	// ================================================================ legacy

	/**
	 * A synced note or folder whose name has "#" cannot be linked in Obsidian ("#" always starts
	 * a heading in a link). Each one is renamed once to the linkable name — "＃", which looks
	 * the same; BookStack keeps "#" — through Obsidian, which updates every link to it. Reported.
	 */
	private async renameForLinks(): Promise<void> {
		for (const e of this.sortedEntries()) {
			const name = localNameOf(e.path);
			if (!name.includes("#") || !this.local.has(e.path) || this.isBlocked(e.path) || !this.remote.get(keyOf(e.type, e.id))) continue;
			const fixed = name.replace(/#/g, "＃");
			const target = joinPath(dirname(e.path), fixed + extOf(e.type));
			if (this.takenLower(target.toLowerCase())) {
				this.report.warnings.push(`${e.path}: not renamed to "${fixed}" (that name is taken) — Obsidian cannot link to a name with "#"`);
				continue;
			}
			const from = e.path;
			await this.guarded(from, async () => {
				await this.renameOnDisk(from, target);
				this.report.renamedOrMoved--; // counted as renamedForLinks instead
				if (e.type === "bookshelf") {
					this.targets.delete(from);
					this.targets.add(target);
					this.opts.onTargetRenamed?.(from, target);
				}
				this.report.renamedForLinks++;
				this.log.info(`renamed ${from} to ${target}: "#" cannot be linked in Obsidian`);
			});
		}
	}

	/**
	 * Setting "Keep the BookStack ID in each note": every synced note carries
	 * `bookstack: page/<id>` among its properties (written when missing or wrong — a copy gets its
	 * own page's ID). Properties never go to BookStack, so nothing is sent; a note that was
	 * unchanged since the last sync stays unchanged for the sync. Checked again only when the
	 * note changed.
	 */
	private async stampIds(): Promise<void> {
		if (!this.opts.idProperty) return;
		for (const e of this.state.all()) {
			if (e.type !== "page" || !this.inTargets(e.path) || this.isBlocked(e.path)) continue;
			await this.guarded(e.path, async () => {
				const st = await this.vault.stat(e.path);
				if (st?.kind !== "file" || e.idChecked === st.mtime) return;
				const text = await this.vault.read(e.path);
				if (noteIdOf(text) === e.id) {
					e.idChecked = st.mtime;
					this.state.dirty = true;
					return;
				}
				const fixed = withNoteId(text, e.id);
				if (!(await this.vault.replace(e.path, text, fixed))) return; // edited meanwhile: next sync
				const hash = hashText(fixed);
				const mtime = await this.verifiedMtime(e.path, hash);
				if (e.hash === hashText(text)) {
					e.hash = hash;
					e.mtime = mtime;
					e.vhash = visibleHash(fixed);
				}
				e.idChecked = mtime;
				this.textCache.delete(e.path);
				this.report.idsWritten++;
				this.state.dirty = true;
			});
		}
	}

	/**
	 * A selected shelf whose folder and BookStack shelf are both gone (deleted on one side and
	 * the deletion synced, or deleted on both): it is reported, so the selection can be dropped —
	 * a folder or shelf of the same name created later must not start syncing by itself.
	 */
	private async findGoneTargets(): Promise<void> {
		const remoteNames = new Set<string>();
		for (const r of this.remote.values()) {
			if (r.type !== "bookshelf") continue;
			remoteNames.add(sanitizeName(r.name).toLowerCase());
			remoteNames.add(legacySanitizeName(r.name).toLowerCase());
		}
		for (const t of this.targets) {
			if ((await this.vault.stat(t)) || this.state.getByPath(t) || remoteNames.has(t.toLowerCase())) continue;
			this.report.goneTargets.push(t);
		}
	}

	/** One-time baseline for entries migrated from the v1 database. */
	private initLegacyEntries(): void {
		for (const e of this.state.all()) {
			if (e.legacySyncedAt === undefined) continue;
			if (!this.inTargets(e.path)) continue;
			const r = this.remote.get(keyOf(e.type, e.id));
			const l = this.localFor(e);
			if (!r || !l) {
				// Never propagate deletions from migrated data: just unlink.
				this.state.remove(e);
				continue;
			}
			if (sanitizeName(r.name) === localNameOf(e.path) || legacySanitizeName(r.name) === localNameOf(e.path)) e.name = r.name;
			else if (e.name !== r.name) e.name = LEGACY_NAME;
			const lp = this.parentEntryOfPath(e.path);
			const localParent = lp === undefined ? undefined : lp === null ? null : keyOf(lp.type, lp.id);
			if (localParent === r.parent) e.parent = r.parent;
			if (e.type === "page") {
				const since = e.legacySyncedAt + LEGACY_TOLERANCE_MS;
				e.hash = l.mtime <= since ? "legacy:unchanged" : "legacy:changed";
				e.rev = Date.parse(r.updatedAt) <= since ? r.rev : "legacy:changed";
			}
			e.syncedPath = e.path;
			delete e.legacySyncedAt;
			this.state.dirty = true;
		}
	}

	// ======================================================== move detection

	/**
	 * Files/folders moved outside Obsidian show up as missing + new. Re-link pages by
	 * content hash and containers by where the majority of their pages went.
	 */
	/**
	 * Same content is a move only if nothing says otherwise: when Obsidian saw the note go, a
	 * move done by another program is the note appearing elsewhere at that same moment. A note
	 * deleted in Obsidian and another one with the same text created later (two notes from the
	 * same template) are a deletion and a new note — never one page renamed.
	 */
	private couldBeMove(from: string, to: string): boolean {
		const gone = this.state.vanished.get(from);
		if (gone === undefined) return true; // Obsidian was not running, or saw nothing: the content decides
		const came = this.state.appeared.get(to);
		return came !== undefined && Math.abs(came - gone) <= 5000;
	}

	private async detectLocalMoves(): Promise<void> {
		const missingPages = this.state
			.all()
			.filter((e) => e.type === "page" && this.inTargets(e.path) && !this.localFor(e) && e.hash && !e.hash.startsWith("legacy"));
		if (missingPages.length === 0) return;

		const unlinked = Array.from(this.local.values()).filter((n) => n.role === "page" && !this.state.getByPath(n.path));
		const oldPaths = new Map<Entry, string>();
		const claimed = new Set<string>();
		if (this.opts.idProperty) {
			// a note carrying the missing page's ID is that note, wherever it went and however edited
			const byId = new Map<number, string[]>();
			for (const n of unlinked) {
				const t = await this.readIfThere(n.path);
				const id = t === null ? null : noteIdOf(t);
				if (id !== null) byId.set(id, [...(byId.get(id) ?? []), n.path]);
			}
			for (const e of missingPages) {
				const candidates = byId.get(e.id);
				if (!candidates || candidates.length !== 1) continue;
				oldPaths.set(e, e.path);
				this.state.setPath(e, candidates[0]);
				claimed.add(candidates[0]);
				this.log.info(`detected move ${oldPaths.get(e)} → ${e.path} (by its BookStack ID)`);
			}
		}
		const byHash = new Map<string, string[]>();
		for (const n of unlinked) {
			if (claimed.has(n.path)) continue;
			const t = await this.readIfThere(n.path);
			if (t === null) continue;
			const h = hashText(t);
			byHash.set(h, [...(byHash.get(h) ?? []), n.path]);
		}
		for (const e of missingPages) {
			if (oldPaths.has(e)) continue;
			const candidates = byHash.get(e.hash!);
			if (!candidates || candidates.length !== 1) continue;
			if (!this.couldBeMove(e.path, candidates[0])) continue;
			oldPaths.set(e, e.path);
			this.state.setPath(e, candidates[0]);
			byHash.delete(e.hash!);
			this.log.info(`detected move ${oldPaths.get(e)} → ${e.path}`);
		}

		// Containers: a missing folder whose re-linked pages all ended up in one unlinked folder.
		const missingContainers = this.state
			.all()
			.filter((e) => e.type !== "page" && e.type !== "bookshelf" && this.inTargets(e.path) && !this.localFor(e));
		for (const c of missingContainers) {
			const votes = new Map<string, number>();
			for (const [e, oldPath] of oldPaths) {
				const rel = rebase(oldPath, c.path, "");
				if (rel === null) continue;
				// new folder at the same depth as the container
				const newDir = e.path.split("/").slice(0, depth(c.path)).join("/");
				if (!this.local.has(newDir) || this.state.getByPath(newDir)) continue;
				votes.set(newDir, (votes.get(newDir) ?? 0) + 1);
			}
			if (votes.size !== 1) continue;
			const [newDir] = Array.from(votes.keys());
			const node = this.local.get(newDir)!;
			if (node.role !== c.type) continue;
			this.log.info(`detected folder move ${c.path} → ${newDir}`);
			// move the container and its not-yet-relinked descendants
			const from = c.path;
			for (const d of this.state.descendants(from)) {
				if (!this.localFor(d)) {
					const np = rebase(d.path, from, newDir);
					if (np !== null) this.state.setPath(d, np);
				}
			}
			this.state.setPath(c, newDir);
		}
	}

	// ============================================================ reconcile

	private dormant(e: Entry, why: string): void {
		this.blocked.add(e.path);
		this.report.warnings.push(`${e.path}: ${why}`);
	}

	private isBlocked(path: string): boolean {
		for (const b of this.blocked) if (isSameOrUnder(path, b)) return true;
		return false;
	}

	private async reconcileEntry(e: Entry): Promise<void> {
		if (!this.state.get(keyOf(e.type, e.id))) return; // removed while processing a parent
		if (!this.inTargets(e.path)) {
			// A deselected shelf or a changed sync folder leave paths as they were: never here.
			if (!this.inTargets(e.syncedPath) || this.isBlocked(e.path)) return;
			// Moved out of the synced shelves (the move was reported, so the last synced path is
			// still inside them) — out of the sync folder, or into a folder that is not a selected
			// shelf: nothing syncs it any more, so it leaves BookStack, exactly like a local
			// deletion (same safety rules). The local copy, wherever it went, is never touched.
			await this.movedOut(e);
			return;
		}
		if (this.isBlocked(e.path)) return;

		const key = keyOf(e.type, e.id);
		const r = this.remote.get(key);
		const node = this.local.get(e.path);
		if (node && node.kind === expectedKind(e.type) && node.role !== e.type) {
			this.dormant(e, `a ${e.type} cannot live at this depth in BookStack; item left unsynced (move it back to sync it)`);
			return;
		}
		const l = this.localFor(e);

		if (!r && this.remoteAll.has(key)) {
			this.dormant(e, `no longer in a synced shelf in BookStack; local copy kept but not synced`);
			return;
		}
		await this.guarded(e.path, async () => {
			if (!r && !l) {
				this.forgetTree(e);
			} else if (!r && l) {
				await this.remoteGone(e);
			} else if (r && !l) {
				await this.localGone(e, r);
			} else if (r && l) {
				if (e.type === "book" && e.pendingShelf && e.parent) {
					const shelfId = Number(e.parent.slice("bookshelf:".length));
					const res = await this.attempt("shelve-book", e.path, e.path, () => this.api.addBookToShelf(shelfId, e.id));
					if (res.ok) {
						delete e.pendingShelf;
						this.state.dirty = true;
					} else this.reportUnshelved(e.path, e.name);
				}
				const res = await this.reconcileStructure(e, r);
				if (res === "defer") {
					this.deferred.push(e);
					return;
				}
				if (e.type === "page") await this.reconcileContent(e, r);
			}
		});
	}

	private async movedOut(e: Entry): Promise<void> {
		const key = keyOf(e.type, e.id);
		const r = this.remote.get(key);
		if (!r) {
			// already gone in BookStack (or no longer in a synced shelf there): just unlink
			if (!this.remoteAll.has(key)) this.forgetTree(e);
			return;
		}
		await this.guarded(e.path, () => this.localGone(e, r, "moved out of the synced folders"));
	}

	private forgetTree(e: Entry): void {
		for (const d of this.state.descendants(e.path)) this.state.remove(d);
		this.state.remove(e);
	}

	private planDeletion(e: Entry, side: "local" | "remote", extraRemote: Entry[] = []): void {
		this.deletions.push({ entry: e, side, extraRemote });
		this.blocked.add(e.path);
	}

	// ------------------------------------------------------------ gone cases

	private async localDirty(e: Entry): Promise<boolean> {
		const l = this.localFor(e);
		if (!l) return false;
		if (e.hash && e.mtime !== undefined && l.mtime === e.mtime) return false;
		return hashText(await this.readText(e.path)) !== e.hash;
	}

	private async subtreeLocallyDirty(e: Entry): Promise<boolean> {
		if (e.type === "page") return this.localDirty(e);
		for (const d of this.state.descendants(e.path)) {
			if (d.type === "page" && (await this.localDirty(d))) return true;
		}
		for (const n of this.local.values()) {
			if (n.role === "page" && isSameOrUnder(n.path, e.path) && !this.state.getByPath(n.path)) return true;
		}
		return false;
	}

	private remoteSubtreeDirty(e: Entry, r: RemoteNode): boolean {
		const nodes = [r, ...this.remoteDescendants(r.key)];
		for (const n of nodes) {
			if (n.type !== "page") continue;
			const entry = this.state.get(n.key);
			if (!entry) return true; // created remotely since last sync
			if (entry.rev !== n.rev) return true;
		}
		return false;
	}

	/** Linked item exists locally but is gone from BookStack. */
	private async remoteGone(e: Entry): Promise<void> {
		if (!this.canPull) {
			// push mirror: recreate remotely
			this.forgetTree(e);
			this.report.warnings.push(`${e.path}: deleted in BookStack, re-uploading (push mode)`);
			return;
		}
		if (await this.subtreeLocallyDirty(e)) {
			this.forgetTree(e);
			this.report.warnings.push(
				this.canPush
					? `${e.path}: deleted in BookStack but modified locally — re-uploading local version`
					: `${e.path}: deleted in BookStack but modified locally — kept locally, now unlinked`,
			);
			if (!this.canPush) this.blocked.add(e.path);
			return;
		}
		if (e.type !== "page") {
			// Never trash files the sync does not manage (images, deeper notes, ...):
			// trash only the synced notes and keep the folder with everything else.
			const raw = await this.vault.list(e.path);
			const unmanaged = raw.filter((v) => v.kind === "file" && this.state.getByPath(v.path)?.type !== "page");
			if (unmanaged.length > 0) {
				const pages = this.state.descendants(e.path).filter((d) => d.type === "page");
				for (const p of pages) this.planDeletion(p, "local");
				// The book/chapter stays linked (and blocked) until its notes are really gone: removed
				// now, a deletion waiting for confirmation (or failing) would leave a folder of notes
				// the next sync takes for a NEW book — and recreates in BookStack.
				if (pages.length === 0) {
					for (const c of [e, ...this.state.descendants(e.path).filter((d) => d.type !== "page")]) this.state.remove(c);
				}
				this.blocked.add(e.path);
				this.report.warnings.push(
					pages.length > 0
						? `${e.path}: deleted in BookStack; its notes go to the trash, the folder is kept because it contains ${unmanaged.length} file(s) that are not synced`
						: `${e.path}: deleted in BookStack; the folder is kept because it contains ${unmanaged.length} file(s) that are not synced`,
				);
				return;
			}
		}
		this.planDeletion(e, "local");
	}

	/** Linked remote descendants whose local copy now lives outside `e` (moved away locally). */
	/**
	 * The container (gone locally) still holds, in BookStack, items that were moved out of it
	 * locally and whose move is not applied yet: deleting it now would delete them too.
	 */
	private stillHoldsMovedItems(e: Entry, r: RemoteNode): boolean {
		// Is `key` (still) inside the container in BookStack? Parents are updated as soon as a move
		// is applied, so this follows the current chain (a page in a chapter that moved away is out).
		const inside = (key: string | undefined): boolean => {
			for (let k = key, hops = 0; k !== undefined && hops < 8; hops++) {
				if (k === r.key) return true;
				k = this.state.get(k)?.parent;
			}
			return false;
		};
		for (const n of this.remoteDescendants(r.key)) {
			const d = this.state.get(n.key);
			// moved out locally into another synced place (moved anywhere else, it is deleted anyway)
			const movedAway = d && this.localFor(d);
			if (d && movedAway && !isSameOrUnder(d.path, e.path) && inside(d.parent)) return true;
		}
		return false;
	}

	/**
	 * Links whose target changed since the note was synced, though the note itself did not:
	 * - a note links to a note that has since been synced (created later in this very run,
	 *   or in a later one) → re-push: the [[link]] becomes a real BookStack link;
	 * - its target is no longer synced (deleted, moved out) → re-push: back to [[as written]];
	 * - a page's BookStack text links to a page that has since been synced → re-pull it
	 *   (if the note was not edited meanwhile): the link becomes a [[link]].
	 */
	private async relink(): Promise<void> {
		for (const e of this.state.all()) {
			if (e.type !== "page" || !this.inTargets(e.path) || this.isBlocked(e.path) || !this.localFor(e)) continue;
			if (this.canPush && e.linkDeps?.length) {
				let changed = false;
				for (const d of e.linkDeps) {
					const now = await this.resolveNote(d.linkpath, e.path);
					if ((now?.id ?? null) !== d.id) {
						changed = true;
						break;
					}
				}
				// a BookStack change this run did not settle (skipped conflict, refusal, error) is never overwritten
				const r = this.remote.get(keyOf("page", e.id));
				if (changed && r && r.rev !== e.rev) continue;
				if (changed) {
					await this.guarded(e.path, async () => {
						await this.pushContent(e);
					});
					continue;
				}
			}
			// a page it links to now has a note: pulled again so the link becomes a [[link]]
			if (this.canPull && e.remoteUnresolved?.some((id) => this.linkableNote(id) !== null)) {
				await this.guarded(e.path, async () => {
					const text = await this.vault.read(e.path);
					if (hashText(text) !== e.hash) return; // edited meanwhile: converted at its next pull
					await this.pullContent(e, await this.api.getPageContent(e.id), hashText(text));
				});
			}
		}
	}

	/** Items missing here not taken for deleted, the sync data coming from another device. */
	private restoredNotHere = 0;

	/** Items deleted (or about to be) by this run, across its deletion lists: the threshold is per sync. */
	private deletedThisRun = 0;

	/** Container deletions waiting for their moved-out contents (retried at the end of the run). */
	private postponed: { e: Entry; r: RemoteNode; how: string; warning: string }[] = [];

	private async retryPostponedDeletions(): Promise<void> {
		const all = this.postponed;
		this.postponed = [];
		const ready = all.filter(({ e, r }) => this.state.get(keyOf(e.type, e.id)) === e && !this.localFor(e) && !this.stillHoldsMovedItems(e, r));
		if (ready.length === 0) return;
		this.deletions = [];
		for (const p of ready) {
			// its contents were moved out during this run: delete it now, not one sync later
			const i = this.report.warnings.indexOf(p.warning);
			if (i >= 0) this.report.warnings.splice(i, 1);
			this.blocked.delete(p.e.path);
			await this.guarded(p.e.path, () => this.localGone(p.e, p.r, p.how));
		}
		// at the end of the run: what BookStack refuses to delete is pulled back only by the next sync
		this.retryingPostponed = true;
		try {
			await this.executeDeletions();
		} finally {
			this.retryingPostponed = false;
		}
	}

	private retryingPostponed = false;

	/** Linked item exists in BookStack but is gone locally (deleted, or moved out of the synced folders). */
	private async localGone(e: Entry, r: RemoteNode, how = "deleted locally"): Promise<void> {
		if (!this.canPush) {
			this.forgetTree(e); // pull mirror: re-download
			return;
		}
		if (this.state.fromAnotherDevice) {
			// The sync data comes from another device: this note may just not have arrived here yet
			// (Obsidian Sync still copying). Never a deletion: it is downloaded again (it is the same
			// note when it arrives); a note really deleted here is deleted by a later sync.
			this.forgetTree(e);
			this.restoredNotHere++;
			return;
		}
		if (e.type !== "page" && this.stillHoldsMovedItems(e, r)) {
			// Contents were moved elsewhere before the folder was deleted: deleting the remote
			// container now would delete them too. Their moves are applied first (later in this
			// run); the container is deleted at the end of the run once it no longer holds them.
			const warning = `${e.path}: deletion postponed until the items moved out of it are synced`;
			this.report.warnings.push(warning);
			this.postponed.push({ e, r, how, warning });
			this.blocked.add(e.path);
			return;
		}
		if (this.opts.direction === "both" && this.remoteSubtreeDirty(e, r)) {
			this.forgetTree(e);
			this.report.warnings.push(`${e.path}: ${how} but changed in BookStack — restoring it from BookStack`);
			return;
		}
		// Deleting a shelf in BookStack does not delete its books: delete them explicitly —
		// but only books currently on this shelf (live membership) that are gone locally too.
		const extra: Entry[] = [];
		if (e.type === "bookshelf") {
			for (const n of this.remoteChildren.get(r.key) ?? []) {
				const b = this.state.get(n.key);
				if (!b || this.localFor(b)) continue;
				if ((this.bookShelves.get(n.id) ?? []).length > 1) continue; // also on another synced shelf
				extra.push(b);
			}
		}
		this.planDeletion(e, "remote", extra);
	}

	// ------------------------------------------------------------- structure

	private async reconcileStructure(e: Entry, r: RemoteNode): Promise<"done" | "defer"> {
		const lpEntry = this.parentEntryOfPath(e.path);
		const localParent = lpEntry === undefined ? undefined : lpEntry === null ? null : keyOf(lpEntry.type, lpEntry.id);
		const localName = localNameOf(e.path);
		const localRenamed = localNameOf(e.syncedPath) !== localName;
		const localMoved = localParent !== e.parent;
		const remoteRenamed = r.name !== e.name;
		const remoteMoved = r.parent !== e.parent;
		const dir = this.opts.direction;

		const pullName = remoteRenamed && this.canPull && !(localRenamed && dir === "push");
		const pushName = !pullName && localRenamed && this.canPush;
		const pullMove = remoteMoved && this.canPull && !(localMoved && dir === "push");
		const pushMove = !pullMove && localMoved && this.canPush;

		if (localRenamed && remoteRenamed && pullName && sanitizeName(r.name) !== localName) {
			this.report.warnings.push(`${e.path}: renamed on both sides, keeping BookStack name "${r.name}"`);
		}

		// ---- remote → local
		if (pullName || pullMove) {
			let parentPath = dirname(e.path);
			if (pullMove) {
				const pe = r.parent ? this.state.get(r.parent) : undefined;
				if (r.parent && (!pe || !this.local.has(pe.path))) return "defer";
				parentPath = pe ? pe.path : "";
			}
			const wanted = pullName ? sanitizeName(r.name) : localName;
			let target = joinPath(parentPath, wanted + extOf(e.type));
			if (e.type === "bookshelf") target = e.path; // shelf folder name is the target name; handled by onTargetRenamed
			if (target !== e.path) {
				if (target.toLowerCase() !== e.path.toLowerCase() && this.takenLower(target.toLowerCase())) {
					target = uniquePath(parentPath, wanted, extOf(e.type), (p) => this.takenLower(p));
				}
				await this.renameOnDisk(e.path, target);
			}
			if (e.type === "bookshelf" && pullName && sanitizeName(r.name) !== e.path) {
				const newTop = sanitizeName(r.name);
				this.vault.followShelf?.(e.path, newTop); // the renamed folder stays where the shelf is
				// a folder of that name next to it may be anything of the user's (outside the shelves the
				// sync lists): asked to the vault itself
				const taken = this.takenLower(newTop.toLowerCase()) || (await this.vault.stat(newTop)) !== null;
				if (newTop.toLowerCase() === e.path.toLowerCase() || !taken) {
					const old = e.path;
					await this.renameOnDisk(old, newTop);
					this.targets.delete(old);
					this.targets.add(newTop);
					this.opts.onTargetRenamed?.(old, newTop);
				} else {
					this.report.warnings.push(`Shelf renamed to "${r.name}" but folder "${newTop}" already exists; folder not renamed`);
				}
			}
		}

		// ---- local → remote
		let pushedName: string | undefined;
		let renamed = false;
		if (pushName) {
			const wanted = remoteNameFor(localNameOf(e.path), e.name); // what a file name cannot hold is kept from BookStack
			const res = await this.attempt("rename", e.path, e.path, async () => {
				if (e.type === "bookshelf") return (await this.api.renameShelf(e.id, wanted)).name;
				if (e.type === "book") return (await this.api.renameBook(e.id, wanted)).name;
				if (e.type === "chapter") return (await this.api.updateChapter(e.id, { name: wanted })).name;
				const page = await this.api.updatePage(e.id, { name: wanted });
				if (e.rev === r.rev) e.rev = pageRev(page); // our own change, not a remote edit
				r.rev = pageRev(page);
				return page.name;
			});
			if (res.ok) {
				pushedName = res.value;
				// the snapshot of BookStack follows our own change: a later pass of this run (a
				// deferred move) must not take it for a rename made in BookStack
				r.name = pushedName;
				renamed = true;
				this.report.renamedOrMoved++;
			}
		}
		let pushedParent: string | undefined;
		let moved = false;
		if (pushMove) {
			if (localParent === null || (localParent === undefined && e.type !== "bookshelf")) {
				// the move waits for its folder; a rename already sent is done: saved now, or it
				// would be sent again (and a later rename taken for a BookStack one, then undone)
				if (renamed) {
					e.name = pushedName!;
					e.syncedPath = joinPath(dirname(e.syncedPath), basename(e.path));
					this.state.dirty = true;
				}
				return "defer";
			}
			const pe = this.state.get(localParent!)!;
			const res = await this.attempt("move", e.path, `${e.path}\u0000${localParent}`, async () => {
				if (e.type === "page") {
					const page = await this.api.updatePage(e.id, pe.type === "chapter" ? { chapter_id: pe.id } : { book_id: pe.id });
					if (e.rev === r.rev) e.rev = pageRev(page);
					r.rev = pageRev(page);
				} else if (e.type === "chapter") {
					await this.api.updateChapter(e.id, { book_id: pe.id });
				} else if (e.type === "book") {
					await this.api.addBookToShelf(pe.id, e.id); // add first: never leave the book unshelved
					const old = e.parent?.startsWith("bookshelf:") ? Number(e.parent.slice(10)) : undefined;
					if (old !== undefined && old !== pe.id && this.remoteAll.has(e.parent!)) {
						try {
							await this.api.removeBookFromShelf(old, e.id);
						} catch (err) {
							// cannot take it off the old shelf: undo the add, never leave it on both
							if (err instanceof BookStackError && err.kind === "forbidden") {
								await this.api.removeBookFromShelf(pe.id, e.id).catch(() => undefined);
							}
							throw err;
						}
					}
				}
			});
			if (res.ok) {
				pushedParent = localParent!;
				moved = true;
				this.report.renamedOrMoved++;
			}
		}

		// ---- baseline (a refused rename/move stays pending: local and BookStack keep their own)
		if (renamed) e.name = pushedName!;
		else if (pullName || !remoteRenamed) e.name = r.name;
		if (moved) e.parent = pushedParent;
		else if (pullMove || !remoteMoved) e.parent = r.parent;
		// what is now in sync: the name and the place independently (a refused move must not
		// make a successful rename look pending, and vice versa)
		const nameDone = renamed || pullName || !localRenamed;
		e.syncedPath = joinPath(dirname(e.path), nameDone ? basename(e.path) : basename(e.syncedPath));
		this.state.dirty = true;
		return "done";
	}

	private async retryDeferred(e: Entry): Promise<void> {
		const r = this.remote.get(keyOf(e.type, e.id));
		if (!r || !this.localFor(e)) {
			this.report.warnings.push(`${e.path}: pending move could not be applied (item changed during sync), will retry`);
			return;
		}
		if ((await this.reconcileStructure(e, r)) === "defer") {
			this.report.notSynced.push({
				path: e.path,
				reason: "moved into a folder that is not in BookStack: it stays at its old place there (its content still syncs)",
			});
		}
		// content syncs whatever happened to the move
		if (e.type === "page") await this.reconcileContent(e, r);
	}

	// --------------------------------------------------------------- content

	private async reconcileContent(e: Entry, r: RemoteNode): Promise<void> {
		const l = this.localFor(e)!;
		let localText: string | undefined;
		let localHash: string | undefined;
		let localChanged: boolean;
		if (e.hash === "legacy:unchanged") {
			localText = await this.readText(e.path);
			localHash = hashText(localText);
			e.hash = localHash;
			e.mtime = l.mtime;
			localChanged = false;
		} else if (e.hash && e.mtime !== undefined && l.mtime === e.mtime) {
			localChanged = false;
		} else {
			localText = await this.readText(e.path);
			localHash = hashText(localText);
			localChanged = localHash !== e.hash;
			if (!localChanged) e.mtime = l.mtime; // touched but identical
			else if (e.vhash !== undefined && visibleHash(localText) === e.vhash) {
				// only properties BookStack never sees changed (aliases, cssclasses…): nothing to send
				e.hash = localHash;
				e.mtime = l.mtime;
				this.state.dirty = true;
				localChanged = false;
			}
		}
		// a changed/new embedded image or attachment is a local change too
		let filesOnly = false;
		if (!localChanged && this.canPush && (await this.assetsDirty(e, localText))) localChanged = filesOnly = true;
		// (push only: a BookStack change already reported is not one to fetch again)
		const remoteChanged = r.rev !== e.rev && !(this.opts.direction === "push" && r.rev === e.seenRev);
		if (!localChanged && !remoteChanged) {
			await this.rememberVisible(e, localText);
			await this.rememberLinkIdentity(e, localText);
			return;
		}

		localText ??= await this.readText(e.path);
		localHash ??= hashText(localText);
		// Only links changed, rewritten by Obsidian because a note they point to was renamed or
		// moved (by the sync, or by the user): for BookStack the note says the same thing.
		const linksOnly = localChanged && !filesOnly && (await this.onlyLinksChanged(e, localText));

		if (localChanged && !remoteChanged) {
			if (this.canPush) await this.pushContent(e, r.rev); // as BookStack is in this sync (push only: also a change already reported)
			else if (linksOnly) await this.adoptLocal(e, localText, localHash, l.mtime); // pull only: nothing to send
			return;
		}

		const rc = await this.api.getPageContent(e.id);
		const pulled = await this.localBody(e, rc, e.assets);
		const remoteAsLocal = pulled.body;
		if (sameContent(localText, remoteAsLocal, rc.tags, e.tagNames) && !(await this.assetsDirty(e, localText))) {
			e.tagNames = rememberTags(rc.tags);
			this.setBaseline(e, localHash, l.mtime, rc.rev, rc, localText);
			await this.recordPulledLinks(e, pulled);
			return;
		}
		if ((filesOnly || linksOnly) && this.canPull) {
			// The note's text was not edited here: an embedded file changed, or Obsidian rewrote its
			// links. BookStack's text is taken (its links written with the notes' current names),
			// then a changed file is sent with it — never a conflict, never BookStack's edit pushed over.
			if ((await this.pullContent(e, rc, localHash)) && filesOnly) await this.pushContent(e);
			return;
		}
		if (localChanged && isRecordedRemote(e.rhash, rc.markdown, rc.tags)) {
			// Only the revision moved (rename/move in BookStack): the text there is what we
			// last synced, so this is a plain local edit — not a conflict.
			if (this.canPush) await this.pushContent(e, rc.rev);
			return;
		}
		if (!localChanged) {
			if (this.canPull) await this.pullContent(e, rc, localHash);
			else {
				// push only: BookStack mirrors the vault. Its edit is not downloaded; the next change
				// made in Obsidian replaces it (BookStack keeps it in its revisions). Said once, not
				// fetched again while in push only — and still downloaded if the mode changes.
				e.seenRev = rc.rev;
				this.state.dirty = true;
				this.report.warnings.push(
					`${e.path}: changed in BookStack — not downloaded (push only: BookStack mirrors the vault; the next change in Obsidian replaces it)`,
				);
			}
			return;
		}
		if (this.opts.direction !== "both") {
			// one-way: one side mirrors the other, there is nothing to choose
			await this.mirrorOneWay(e, rc, localHash, l.mtime);
			return;
		}
		const choice = await this.opts.resolveConflict({
			path: e.path,
			type: "page",
			reason: "both-modified",
			localText,
			// shown with the note's own properties, so only real differences stand out
			remoteText: this.inLocalFormat(remoteAsLocal, rc.tags, localText),
		});
		await this.applyChoice(e, choice, rc, localHash, l.mtime);
	}

	/** BookStack content written as the local note: its own properties, and its tag format kept. */
	private inLocalFormat(body: string, tags: PageContent["tags"], localText: string): string {
		const n = parseNote(localText);
		return renderNote(body, tags, n.prefix, n.legacyFooter);
	}

	/**
	 * Both sides changed in a one-way mode: the side mirrored wins. Push only: the vault's version
	 * goes to BookStack (which keeps the replaced one in its revisions). Pull only: BookStack's
	 * version replaces the note (Obsidian keeps the replaced one in File recovery).
	 */
	private async mirrorOneWay(e: Entry, rc: PageContent, localHash: string, mtime: number | undefined): Promise<void> {
		const push = this.opts.direction === "push";
		this.report.warnings.push(
			push
				? `${e.path}: changed on both sides — the vault's version replaced BookStack's (push only; BookStack keeps the previous one in its revisions)`
				: `${e.path}: changed on both sides — BookStack's version replaced the note (pull only; Obsidian keeps the previous one in File recovery)`,
		);
		await this.applyChoice(e, push ? "local" : "remote", rc, localHash, mtime ?? 0);
	}

	/** Pull only, links rewritten by Obsidian: the note's current text is what BookStack has, for BookStack. */
	private async adoptLocal(e: Entry, text: string, hash: string, mtime: number): Promise<void> {
		e.hash = hash;
		e.mtime = mtime;
		e.vhash = visibleHash(text);
		const deps = await this.linkDepsOf(e.path, parseNote(text).body);
		e.linkDeps = deps.length ? deps : undefined;
		this.state.dirty = true;
	}

	/** Remember what BookStack has now (exact identity, and the same without link texts). */
	private rememberRemote(e: Entry, markdown: string, tags: ApiTag[]): void {
		e.rhash = remoteIdentity(markdown, tags);
		e.lhash = this.linkIdentity(markdown, tags);
		this.state.dirty = true;
	}

	/**
	 * Identity of BookStack content with every link to a BookStack page reduced to the page (and
	 * heading) it goes to: "[Old name](…/link/7)" and "[New name](…/link/7)" are the same.
	 */
	private linkIdentity(markdown: string, tags: ApiTag[]): string {
		const reduced = markdown.replace(
			/(!?)\[((?:\\.|[^\]\n\\])*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"\n]*")?\s*\)/g,
			(m: string, bang: string, _label: string, url: string) => {
				if (bang) return m;
				const id = this.pageIdOfUrl(url);
				return id === null ? m : `\u0000page:${id}${url.includes("#") ? url.slice(url.indexOf("#")) : ""}\u0000`;
			},
		);
		return "v2|" + hashText(`${reduced}\n\u0000${exactTagKey(tags)}`);
	}

	/** The BookStack page a link address goes to (/link/<id>, /books/<book>/page/<page>), or null. */
	private pageIdOfUrl(url: string): number | null {
		const m = /\/link\/(\d+)(?:[#?]|$)|\/books\/([^/#?]+)\/page\/([^/#?]+)/.exec(url);
		if (!m) return null;
		if (m[1]) return Number(m[1]);
		const dec = (x: string) => {
			try {
				return decodeURIComponent(x);
			} catch {
				return x;
			}
		};
		return this.pageSlugs.get(`${dec(m[2])}/${dec(m[3])}`) ?? null;
	}

	/**
	 * What the note would send BookStack, without sending or uploading anything: its files as
	 * recorded (null if one is new or changed: then it is a real change anyway), its links as now.
	 */
	private async remoteFormNow(e: Entry, text: string): Promise<{ markdown: string; tags: ApiTag[] } | null> {
		const note = parseNote(text);
		const reps = new Map<string, string>();
		for (const ref of findAssetRefs(note.body)) {
			let rec = this.pinnedRecord(e, ref);
			if (!rec) {
				const p = await this.vault.resolveLink(ref.linkpath, e.path);
				rec = (e.assets ?? []).find((a) => !isMarker(a) && a.path === p);
			}
			if (!rec || rec.id === 0 || rec.missing) return null;
			const st = await this.vault.stat(rec.path);
			if (!st || st.mtime !== rec.mtime) return null;
			reps.set(ref.token, remoteToken(rec.kind, ref.label, rec.url));
		}
		const linked = await this.linkRemote(e, toRemoteMarkdown(note.body, reps));
		return { markdown: linked.markdown, tags: noteTags(note, await this.knownTagNames(e)) };
	}

	/**
	 * Did the note change only the way Obsidian rewrites links when a note they go to is renamed
	 * or moved? Every link is either as it was, or the same link (same alias, heading, form) now
	 * naming the renamed note — and for BookStack the note is the same (same text, same pages).
	 * A link edited by the user (another alias, another target) is a real edit.
	 */
	private async onlyLinksChanged(e: Entry, text: string): Promise<boolean> {
		const body = parseNote(text).body;
		const links = findNoteLinks(body);
		if (e.lhash === undefined || links.length === 0) return false;
		const known = new Set((e.links ?? []).map((r) => r.local));
		const before = (e.links ?? []).map((r) => findNoteLinks(r.local)[0]).filter((x) => x !== undefined);
		const deps = e.linkDeps ?? [];
		let renamed = false;
		for (const l of links) {
			if (known.has(l.token)) continue; // as it was (converted)
			const now = l.linkpath === "" ? null : await this.resolveNote(l.linkpath, e.path);
			if (deps.some((d) => d.linkpath === l.linkpath && d.id === (now?.id ?? null))) continue; // as it was
			if (!now || now.id === null) return false;
			const was = before.find(
				(o) =>
					o.linkpath !== l.linkpath &&
					o.form === l.form &&
					o.embed === l.embed &&
					o.alias === l.alias &&
					o.heading === l.heading &&
					o.block === l.block &&
					deps.some((d) => d.linkpath === o.linkpath && d.id === now.id),
			);
			if (!was) return false;
			renamed = true;
		}
		if (!renamed) return false;
		const form = await this.remoteFormNow(e, text);
		return form !== null && this.linkIdentity(form.markdown, form.tags) === e.lhash;
	}

	/**
	 * Notes synced before link identities were recorded get theirs while they are in sync (their
	 * BookStack form is what BookStack has): from then on, a link rewritten by Obsidian is known.
	 */
	private async rememberLinkIdentity(e: Entry, knownText: string | undefined): Promise<void> {
		if (e.lhash !== undefined || !e.links?.length) return;
		const now = await this.remoteFormNow(e, knownText ?? (await this.readText(e.path)));
		if (now === null) return;
		e.lhash = this.linkIdentity(now.markdown, now.tags);
		this.state.dirty = true;
	}

	/**
	 * Once per note synced by an earlier version: remember what it shows BookStack, so that
	 * editing only its other properties never pushes. Reads the note; never writes it.
	 */
	private async rememberVisible(e: Entry, knownText: string | undefined): Promise<void> {
		if (e.vhash !== undefined) return;
		e.vhash = visibleHash(knownText ?? (await this.readText(e.path)));
		this.state.dirty = true;
	}

	/** Has an embedded file changed (or a new one become resolvable) since it was uploaded? */
	private async assetsDirty(e: Entry, text: string | undefined): Promise<boolean> {
		for (const a of e.assets ?? []) {
			if (isMarker(a)) continue;
			const st = await this.vault.stat(a.path);
			if (!st) {
				if (a.missing) continue; // already handled: BookStack keeps its copy
				return true;
			}
			if (a.missing) return true; // the file is back
			if (st.mtime === a.mtime) continue;
			// touched/copied but identical (e.g. the vault was copied elsewhere): not a change
			if (a.id !== 0 && hashBytes(await this.vault.readBinary(a.path)) === a.hash) {
				a.mtime = st.mtime;
				this.state.dirty = true;
				continue;
			}
			return true;
		}
		if (text !== undefined) {
			const known = new Set((e.assets ?? []).map((a) => a.path));
			for (const ref of findAssetRefs(parseNote(text).body)) {
				if (this.pinnedRecord(e, ref)) continue; // already tied to a recorded file
				const p = await this.vault.resolveLink(ref.linkpath, e.path);
				if (p && !/\.md$/i.test(p) && !known.has(p)) return true;
			}
		}
		return false;
	}

	/**
	 * Upload/replace the files a note embeds or links, delete the ones it no longer uses,
	 * and return the body with local references rewritten to BookStack URLs.
	 * A failed upload never blocks the text: its reference is left as written.
	 */
	private async syncAssets(
		e: Entry,
		body: string,
	): Promise<{ body: string; commit: () => Promise<void>; rollback: () => Promise<void> }> {
		const refs = findAssetRefs(body);
		const previous = e.assets ?? [];
		const kept = new Map<string, AssetRecord>();
		const replacements = new Map<string, string>();
		// Changes to EXISTING BookStack files (replace / delete) wait until the page itself was
		// accepted: a refused page update must not leave its images changed or deleted.
		const pendingReplace: { rec: AssetRecord; path: string; data: Uint8Array; hash: string }[] = [];
		const previousIds = new Set(previous.filter((a) => a.id !== 0).map((a) => `${a.kind}:${a.id}`));
		const rollback = async () => {
			// files uploaded for an update that then failed: remove them again. Noted first, so that if
			// the removal fails too (connection lost), the next sync removes them
			const uploaded = Array.from(kept.values()).filter((k) => k.id !== 0 && k.owned && !previousIds.has(`${k.kind}:${k.id}`));
			for (const k of uploaded) this.state.orphans.push({ kind: k.kind, id: k.id });
			if (uploaded.length) this.state.dirty = true;
			await this.removeOrphans();
		};
		for (const ref of refs) {
			if (replacements.has(ref.token)) continue;
			const pinned = this.pinnedRecord(e, ref);
			let path: string | null;
			if (pinned && (await this.vault.stat(pinned.path))?.kind === "file") {
				path = pinned.path;
			} else {
				path = await this.vault.resolveLink(ref.linkpath, e.path);
				// The synced file is gone. Only follow the link to another file if it has the very
				// same content (the file was moved); never upload a different file in its place.
				const same = path !== null && pinned !== undefined && hashBytes(await this.vault.readBinary(path)) === pinned.hash;
				// (a record that was never uploaded has no BookStack copy to keep: just retry)
				if (pinned && pinned.id !== 0 && !same) {
					if (!pinned.missing) {
						this.report.warnings.push(
							`${e.path}: embedded file ${pinned.path} is missing — BookStack keeps its copy; re-link the embed to use another file`,
						);
					}
					kept.set(pinned.path, { ...pinned, missing: true });
					if (pinned.id !== 0) replacements.set(ref.token, remoteToken(pinned.kind, ref.label, pinned.url));
					continue;
				}
			}
			if (!path) continue;
			if (/\.md$/i.test(path)) continue; // a note ("Release v1.2"): a link, never an attachment
			let rec = kept.get(path);
			if (!rec) {
				try {
					rec =
						previous.find((a) => a.path === path) ?? (await this.movedAsset(previous, kept, path)) ?? undefined;
					rec = await this.ensureAsset(e, rec, path, ref.token, ref.linkpath, pendingReplace);
					delete rec.missing;
					// the link text now used for this file (it changes when the file is renamed)
					rec.link = ref.linkpath;
					rec.token = ref.token;
				} catch (err) {
					if (isFatal(err)) throw err;
					if (err instanceof BookStackError && err.kind === "forbidden") {
						// BookStack only lets users who may edit the page add files to it: this is the
						// page update being refused (reported as such by the caller), not a file problem
						await rollback();
						throw err;
					}
					this.report.warnings.push(`${e.path}: could not upload ${path}: ${(err as Error).message}`);
					const st = await this.vault.stat(path);
					// remember the failure so it is retried only when the file changes
					rec = { path, kind: assetKind(path), id: 0, url: "", token: ref.token, link: ref.linkpath, mtime: st?.mtime, hash: "failed", owned: true };
				}
				kept.set(path, rec);
			}
			if (rec.id !== 0) replacements.set(ref.token, remoteToken(rec.kind, ref.label, rec.url));
		}
		const commit = async () => {
			for (const p of pendingReplace) {
				try {
					const res =
						p.rec.kind === "image"
							? await this.api.replaceImage(p.rec.id, p.path.split("/").pop() ?? p.path, p.data)
							: await this.api.replaceAttachment(p.rec.id, p.path.split("/").pop() ?? p.path, p.data);
					p.rec.url = res.url;
					p.rec.hash = p.hash;
					p.rec.mtime = (await this.vault.stat(p.path))?.mtime;
					// the same file recorded by other pages (one BookStack image) is up to date for them too:
					// they must not replace it again
					for (const o of this.state.all()) {
						if (o === e) continue;
						for (const x of o.assets ?? []) {
							if (x.kind === p.rec.kind && x.id === p.rec.id && x.path === p.path) {
								x.url = p.rec.url;
								x.hash = p.rec.hash;
								x.mtime = p.rec.mtime;
							}
						}
					}
				} catch (err) {
					if (isFatal(err)) throw err;
					// Not retried until the file changes again (like a failed upload): its time is
					// recorded, its old hash kept — otherwise every sync would push the page again
					p.rec.mtime = (await this.vault.stat(p.path))?.mtime;
					this.report.warnings.push(
						`${e.path}: could not update ${p.path} in BookStack (${(err as Error).message}); BookStack keeps the previous version until the file changes again`,
					);
				}
			}
			for (const old of previous) {
				if (isMarker(old) || kept.has(old.path) || old.id === 0) continue;
				// reused by a moved file
				if (Array.from(kept.values()).some((k) => k.kind === old.kind && k.id === old.id)) continue;
				// never delete files we did not upload, or that another synced page still uses
				if (!old.owned || this.assetUsedElsewhere(e, old)) continue;
				try {
					if (old.kind === "image") await this.api.deleteImage(old.id);
					else await this.api.deleteAttachment(old.id);
				} catch (err) {
					if (isFatal(err)) throw err;
					this.report.warnings.push(
						`${e.path}: ${old.path} is no longer used by the note, but could not be deleted from BookStack (${(err as Error).message})`,
					);
				}
			}
			const all = [...kept.values(), ...previous.filter(isMarker)];
			e.assets = all.length ? all : undefined;
			for (const a of kept.values()) this.indexAsset(a);
			this.state.dirty = true;
		};
		return { body: toRemoteMarkdown(body, replacements), commit, rollback };
	}

	/**
	 * Remove the uploaded files no page uses (an update failed after they were sent). Gone
	 * already or not ours to remove any more: forgotten. A lost connection stops here (fatal):
	 * the rest is removed by a later sync.
	 */
	private async removeOrphans(): Promise<void> {
		for (const o of [...this.state.orphans]) {
			try {
				if (o.kind === "image") await this.api.deleteImage(o.id);
				else await this.api.deleteAttachment(o.id);
			} catch (err) {
				if (isFatal(err)) throw err;
				if (!(err instanceof BookStackError && (err.kind === "not_found" || err.kind === "forbidden"))) {
					this.report.warnings.push(`an unused ${o.kind} uploaded to BookStack could not be removed (${(err as Error).message}); tried again next sync`);
					continue;
				}
			}
			this.state.orphans = this.state.orphans.filter((x) => x !== o);
			this.state.dirty = true;
		}
	}

	private assetUsedElsewhere(e: Entry, a: AssetRecord): boolean {
		return this.state
			.all()
			.some((o) => o !== e && (o.assets ?? []).some((x) => x.kind === a.kind && x.id === a.id && !isMarker(x)));
	}

	/**
	 * Download the BookStack images/attachments a remote page uses that the vault does not
	 * have yet, into Obsidian's attachment location, and record them so pulling rewrites
	 * their URLs to normal Obsidian links (and pushing reuses them instead of re-uploading).
	 */
	private async localizeAssets(
		pageId: number,
		notePath: string,
		markdown: string,
		existing: AssetRecord[] | undefined,
	): Promise<AssetRecord[] | undefined> {
		const limit = this.opts.maxDownloadBytes ?? 20 * 1024 * 1024;
		if (limit <= 0) return existing;
		// a file not downloaded because of an error, or a limit raised since, is tried again
		const retry = (a: AssetRecord) =>
			isMarker(a) && (a.hash === "retry" || (a.hash.startsWith("too-large:") && Number(a.hash.slice(10)) <= limit));
		const records = (existing ?? []).filter((a) => !retry(a));
		const known = new Set(records.map((r) => r.url));
		for (const ref of findRemoteAssetRefs(markdown)) {
			if (known.has(ref.url)) continue;
			known.add(ref.url);
			const shared = await this.sharedAsset(ref.url);
			if (shared) {
				records.push({ ...shared, ...(await this.localToken(shared.kind, shared.path, ref.inLink)) });
				continue;
			}
			try {
				const rec = await this.download(pageId, notePath, ref, limit);
				records.push(rec);
				this.indexAsset(rec);
				if (!isMarker(rec)) this.report.downloaded++;
			} catch (err) {
				if (isFatal(err)) throw err;
				this.report.warnings.push(
					`${notePath}: could not download ${ref.url}: ${(err as Error).message} (tried again when the page is next pulled)`,
				);
				records.push(this.marker(ref, "retry"));
			}
		}
		return records.length ? records : undefined;
	}

	/**
	 * A remote file that is not downloaded (stays a BookStack link). `why`: "skipped" = never ours
	 * to fetch (not a gallery image, an external link…); "retry" = tried again at the next pull;
	 * "too-large:<bytes>" = tried again once the download limit allows it.
	 */
	private marker(ref: RemoteAssetRef, why = "skipped"): AssetRecord {
		return { path: "", kind: ref.kind, id: 0, url: ref.url, token: "", hash: why };
	}

	/**
	 * A file a synced page already has locally for the same BookStack file: the same address, or
	 * for an image the same original (BookStack's editor shows resized copies, "…/scaled-1680-/x.png").
	 * Indexed once per run (scanning every page per address grew with pages²), kept up to date.
	 */
	private async sharedAsset(url: string): Promise<AssetRecord | undefined> {
		if (!this.assetIndex) {
			this.assetIndex = new Map();
			for (const o of this.state.all()) for (const a of o.assets ?? []) this.indexAsset(a);
		}
		const img = imagePathOf(url);
		for (const key of [url, ...(img ? [`img:${img}`] : [])]) {
			const a = this.assetIndex.get(key);
			if (a && (await this.vault.stat(a.path))?.kind === "file") return a;
		}
		return undefined;
	}

	private assetIndex: Map<string, AssetRecord> | null = null;

	private indexAsset(a: AssetRecord): void {
		if (!this.assetIndex || isMarker(a) || a.id === 0) return;
		if (!this.assetIndex.has(a.url)) this.assetIndex.set(a.url, a);
		const img = a.kind === "image" ? imagePathOf(a.url) : null;
		if (img && !this.assetIndex.has(`img:${img}`)) this.assetIndex.set(`img:${img}`, a);
	}

	/**
	 * The record an embed was synced with. While its file exists the embed stays pinned to it,
	 * so a same-named file added elsewhere in the vault can never take its place.
	 */
	private pinnedRecord(e: Entry, ref: { token: string; linkpath: string }): AssetRecord | undefined {
		// A link names a file by its name: a record whose file has another name (it was renamed
		// since) is not what this link means any more, even if the old link text still matches.
		const linkName = (ref.linkpath.split("/").pop() ?? "").toLowerCase();
		return (e.assets ?? []).find(
			(a) =>
				!isMarker(a) &&
				(a.token === ref.token || (a.link !== undefined && a.link === ref.linkpath)) &&
				(a.path.split("/").pop() ?? "").toLowerCase() === linkName,
		);
	}

	/**
	 * Links written for downloaded files use the full vault path: unambiguous from the start.
	 * A path containing characters that break [[wikilinks]] (e.g. a book named "C# Guide")
	 * is written as a markdown link instead (encoded the way Obsidian reads it back) — as is an
	 * image shown inside a link, `[![x](image)](target)`: Obsidian does not display a ![[embed]] there.
	 */
	private async localToken(kind: "image" | "file", path: string, inLink = false): Promise<{ token: string; link: string }> {
		const link = await this.vault.fullLinkPath(path);
		return { token: fileToken(kind, link, inLink), link };
	}

	/**
	 * A downloaded file under a folder whose path has "#" is linked by its name only (no link
	 * with that path can work in Obsidian), so the name must be the one Obsidian finds: if
	 * another file of the vault has it, a free "name 1.ext" in the same folder is used instead.
	 */
	private async nameObsidianFinds(path: string, fromPath: string): Promise<string> {
		if (!(await this.vault.fullLinkPath(path)).includes("#")) return path;
		const dir = path.slice(0, path.lastIndexOf("/") + 1);
		const name = path.slice(dir.length);
		const dot = name.lastIndexOf(".");
		const fullStem = dot > 0 ? name.slice(0, dot) : name;
		const ext = dot > 0 ? name.slice(dot) : "";
		// "pinout 1" continues as "pinout 2", not "pinout 1 1"
		const numbered = /^(.*\S) (\d+)$/.exec(fullStem);
		const stem = numbered ? numbered[1] : fullStem;
		const first = numbered ? Number(numbered[2]) : 0;
		for (let i = first; ; i++) {
			const candidate = `${dir}${i === 0 ? stem : `${stem} ${i}`}${ext}`;
			const candidateName = candidate.slice(dir.length);
			const found = await this.vault.resolveLink(candidateName, fromPath);
			if ((found === null || found === path) && (candidate === path || !(await this.vault.stat(candidate)))) return candidate;
		}
	}

	/**
	 * Links the plugin wrote for files it DOWNLOADED, in a form Obsidian cannot follow, are
	 * rewritten in the form it follows (fileToken):
	 * - up to 1.0.2, markdown links were fully percent-encoded ("DIY%20%26%20Handcrafting/…"):
	 *   Obsidian does not read "%26" back as "&", so the file was "not found";
	 * - a path with "#" cannot be linked at all: linked by name — and if Obsidian would pick
	 *   another file of that name, the downloaded file is renamed to a name it finds.
	 * Only that exact link text is replaced, in the note only (BookStack keeps the same markup);
	 * links to files the user uploaded are never touched. A note unchanged since the last sync
	 * stays unchanged for the sync.
	 */
	private async repairFileLinks(): Promise<void> {
		const pages = this.state.all().filter((e) => e.type === "page" && e.assets?.length && this.inTargets(e.path) && !this.isBlocked(e.path));
		const downloaded = (a: AssetRecord) => !isMarker(a) && a.id !== 0 && a.owned === false && !!a.link;
		// every link text as the notes hold it now (a rename below changes records of several pages)
		const before = new Map<AssetRecord, string>();
		for (const e of pages) for (const a of e.assets!) if (downloaded(a)) before.set(a, a.token);

		// 1. a downloaded file under a "#" path that Obsidian does not find by its name (another file
		//    has it) gets a free name; every record of that file follows (relocateAssets)
		for (const e of pages) {
			await this.guarded(e.path, async () => {
				for (const a of e.assets!) {
					if (!downloaded(a) || !a.link!.includes("#") || (await this.vault.stat(a.path))?.kind !== "file") continue;
					const name = a.path.slice(a.path.lastIndexOf("/") + 1);
					if ((await this.vault.resolveLink(name, e.path)) === a.path) continue;
					const free = await this.nameObsidianFinds(a.path, e.path);
					if (free === a.path) continue;
					const old = a.path;
					await this.vault.rename(old, free);
					this.state.relocateAssets(old, free);
					this.log.info(`renamed ${old} to ${free}: Obsidian found another file of that name`);
				}
			});
		}

		// 2. each note: its links rewritten in the form Obsidian follows (only the exact text the
		//    plugin wrote; atomically, so an edit saved meanwhile is never replaced)
		for (const e of pages) {
			await this.guarded(e.path, async () => {
				const fixes = new Map<string, string>();
				for (const a of e.assets!) {
					if (!downloaded(a)) continue;
					const was = before.get(a) ?? a.token;
					const good = fileToken(a.kind, a.link!, isMarkdownToken(was));
					if (good !== a.token) {
						a.token = good;
						this.state.dirty = true;
					}
					if (was !== good) fixes.set(was, good);
				}
				if (fixes.size === 0 || (await this.vault.stat(e.path))?.kind !== "file") return;
				const text = await this.vault.read(e.path);
				let fixed = text;
				let count = 0;
				for (const [bad, good] of fixes) {
					const parts = fixed.split(bad);
					count += parts.length - 1;
					fixed = parts.join(good);
				}
				if (count === 0 || !(await this.vault.replace(e.path, text, fixed))) return;
				if (e.hash === hashText(text)) {
					const hash = hashText(fixed);
					e.hash = hash;
					e.mtime = await this.verifiedMtime(e.path, hash);
					e.vhash = visibleHash(fixed);
				}
				this.textCache.delete(e.path);
				this.report.repairedLinks += count;
				this.state.dirty = true;
				this.log.info(`repaired ${count} file link(s) in ${e.path}`);
			});
		}
	}

	private tooLarge(ref: RemoteAssetRef, notePath: string, name: string, bytes: number): AssetRecord {
		this.report.warnings.push(
			`${notePath}: ${name} not downloaded (${Math.ceil(bytes / 1048576)} MB > download limit); it stays a BookStack link`,
		);
		return this.marker(ref, `too-large:${bytes}`);
	}

	private async download(pageId: number, notePath: string, ref: RemoteAssetRef, limit: number): Promise<AssetRecord> {
		let id: number;
		let name: string;
		let data: Uint8Array;
		if (ref.kind === "image") {
			const img = await this.api.findImageByPath(ref.imagePath!);
			if (!img || img.type !== "gallery") return this.marker(ref); // not ours to fetch (drawio, other site, no access)
			id = img.id;
			const fromUrl = decodeURIComponent(ref.imagePath!.split("/").pop() ?? "image");
			const ext = fromUrl.includes(".") ? fromUrl.slice(fromUrl.lastIndexOf(".")) : "";
			name = img.name && ext && !img.name.toLowerCase().endsWith(ext.toLowerCase()) ? img.name + ext : img.name || fromUrl;
			// its size first: an image over the limit is never loaded into memory (phones)
			let size: number | null = null;
			try {
				size = await this.api.imageSize(img.id);
			} catch (err) {
				if (isFatal(err)) throw err; // not told: checked once downloaded
			}
			if (size !== null && size > limit) return this.tooLarge(ref, notePath, name, size);
			data = await this.api.downloadImage(img.id);
		} else {
			// (BookStack's API gives an attachment's content with it, and no size before: checked after)
			const att = await this.api.getAttachment(ref.attachmentId!);
			if (att.external || !att.content) return this.marker(ref);
			// attached to another page: shared once that page has it locally (sharedAsset), so asked again
			if (att.uploaded_to !== pageId) return this.marker(ref, "retry");
			id = att.id;
			data = base64ToBytes(att.content);
			const ext = att.extension ? `.${att.extension}` : "";
			name = ext && !att.name.toLowerCase().endsWith(ext.toLowerCase()) ? att.name + ext : att.name;
		}
		if (data.length > limit) return this.tooLarge(ref, notePath, name, data.length);
		const safe = wikilinkSafeFileName(name);
		const hash = hashBytes(data);
		let path = await this.vault.attachmentPath(safe, notePath);
		// An identical file already there under its plain name (e.g. downloaded by a run that
		// was stopped before it could record it) is reused rather than duplicated as "x 1.png".
		const plain = path.slice(0, path.lastIndexOf("/") + 1) + safe;
		const existing = plain !== path ? await this.vault.stat(plain) : null;
		if (existing?.kind === "file" && hashBytes(await this.vault.readBinary(plain)) === hash) {
			path = plain;
		} else {
			path = await this.nameObsidianFinds(path, notePath);
			await this.vault.createBinary(path, data);
		}
		const st = await this.vault.stat(path);
		this.log.info(`downloaded ${ref.kind} ${path} for ${notePath}`);
		return {
			path,
			kind: ref.kind,
			id,
			url: ref.url,
			...(await this.localToken(ref.kind, path, ref.inLink)),
			mtime: st?.mtime,
			hash,
			owned: false,
		};
	}

	/**
	 * A file moved/renamed in the vault: an earlier record whose file is gone and whose
	 * content matches keeps its BookStack image/attachment (same id and URL, no re-upload).
	 */
	private async movedAsset(previous: AssetRecord[], kept: Map<string, AssetRecord>, path: string): Promise<AssetRecord | null> {
		const kind = assetKind(path);
		const taken = new Set(Array.from(kept.values()).map((k) => `${k.kind}:${k.id}`));
		const candidates: AssetRecord[] = [];
		for (const a of previous) {
			if (isMarker(a) || a.id === 0 || a.kind !== kind || a.path === path || taken.has(`${a.kind}:${a.id}`)) continue;
			if (await this.vault.stat(a.path)) continue; // the old file still exists: not a move
			candidates.push(a);
		}
		if (candidates.length === 0) return null;
		const hash = hashBytes(await this.vault.readBinary(path));
		const match = candidates.find((a) => a.hash === hash);
		if (!match) return null;
		const st = await this.vault.stat(path);
		this.log.info(`${match.path} moved to ${path}: keeping its BookStack ${match.kind}`);
		return { ...match, path, mtime: st?.mtime };
	}

	private async ensureAsset(
		e: Entry,
		rec: AssetRecord | undefined,
		path: string,
		token: string,
		link: string,
		pendingReplace: { rec: AssetRecord; path: string; data: Uint8Array; hash: string }[],
	): Promise<AssetRecord> {
		const st = await this.vault.stat(path);
		if (rec && rec.id !== 0 && st && rec.mtime === st.mtime) return { ...rec, link: rec.link ?? link };
		const data = await this.vault.readBinary(path);
		const hash = hashBytes(data);
		if (rec && rec.id !== 0 && rec.hash === hash) return { ...rec, mtime: st?.mtime, link: rec.link ?? link };
		const kind = assetKind(path);
		const name = path.split("/").pop() ?? path;
		if (rec && rec.id !== 0 && rec.kind === kind) {
			// same BookStack file, new content: replaced in place once the page update is accepted
			const kept = { ...rec, path, link: rec.link ?? link };
			pendingReplace.push({ rec: kept, path, data, hash });
			return kept;
		}
		const res = kind === "image" ? await this.api.uploadImage(e.id, name, data) : await this.api.uploadAttachment(e.id, name, data);
		this.log.info(`uploaded ${kind} ${path} for ${e.path}`);
		return {
			path,
			kind,
			id: res.id,
			url: res.url,
			token: rec?.token ?? token,
			link: rec?.link ?? link,
			mtime: st?.mtime,
			hash,
			// a record that was never uploaded (a failed upload, id 0) is ours once uploaded now
			owned: rec && rec.id !== 0 ? rec.owned : true,
		};
	}

	/**
	 * Apply a conflict decision without ever writing against the sync direction: in a
	 * one-way mode, choosing the side that cannot be written just keeps both as they
	 * are and acknowledges the other side's change.
	 */
	private async applyChoice(e: Entry, choice: Resolution, rc: PageContent, localHash: string, mtime: number): Promise<void> {
		if (choice === "local" && this.canPush) {
			// an answer applies only to what was shown: changed in BookStack while the dialog was open → asked again
			if (pageRev(await this.api.getPage(e.id)) !== rc.rev) {
				this.report.conflicts++;
				this.blocked.add(e.path);
				this.report.warnings.push(`${e.path}: changed in BookStack while you were choosing — nothing applied, asked again`);
				return;
			}
			// (checked just above: not again, a mismatch here would read as a refusal)
			if (!(await this.pushContent(e, null))) {
				// BookStack refused the local version: keep it locally (still pending, retried on
				// "Sync now"), but acknowledge the remote change so the conflict is not asked again
				e.rev = rc.rev;
				this.rememberRemote(e, rc.markdown, rc.tags);
				this.state.dirty = true;
			}
		} else if (choice === "remote" && this.canPull) await this.pullContent(e, rc, localHash);
		else if (choice === "skip") {
			this.report.conflicts++;
			this.blocked.add(e.path); // nothing else may touch it in this run (relink would push over the BookStack edit)
		} else {
			this.setBaseline(e, localHash, mtime, rc.rev, rc);
			this.report.warnings.push(`${e.path}: kept both versions as they are (${this.opts.direction} only)`);
		}
	}

	/** `text`: the local note as now synced (records what it shows BookStack). */
	private setBaseline(
		e: Entry,
		hash: string,
		mtime: number | undefined,
		rev: string,
		remote?: { markdown: string; tags: ApiTag[] },
		text?: string,
	): void {
		e.hash = hash;
		e.mtime = mtime;
		e.rev = rev;
		// the snapshot of BookStack follows our own changes: a later pass must not take them for a remote edit
		const r = this.remote.get(keyOf("page", e.id));
		if (r) r.rev = rev;
		if (remote) this.rememberRemote(e, remote.markdown, remote.tags);
		else e.rhash = e.lhash = undefined;
		delete e.seenRev;
		if (text !== undefined) e.vhash = visibleHash(text);
		this.state.dirty = true;
	}

	// ------------------------------------------------------------------ note links

	/** A link to a NOTE of the vault: [[Note]] means Note.md first (as in Obsidian), then as written. */
	private async resolveNote(linkpath: string, fromPath: string): Promise<ResolvedTarget | null> {
		const tries = /\.md$/i.test(linkpath) ? [linkpath] : [`${linkpath}.md`, linkpath];
		for (const t of tries) {
			const p = await this.vault.resolveLink(t, fromPath);
			if (p && /\.md$/i.test(p)) {
				// a BookStack page only if the note is linked to one that still exists (a deselected
				// shelf keeps its links working; nothing is ever synced because something links to it)
				const en = this.state.getByPath(p);
				const linked = en !== undefined && en.type === "page" && this.remoteAll.has(keyOf("page", en.id));
				return { path: p, id: linked ? en.id : null };
			}
		}
		return null;
	}

	/** Headings of a page with BookStack's anchors (as BookStack has the page now). */
	private async headingsOf(id: number): Promise<PageHeading[]> {
		const cached = this.headingsCache.get(id);
		if (cached) return cached;
		let h: PageHeading[] = [];
		try {
			const rc = await this.api.getPageContent(id);
			h = pageHeadings(rc.rawHtml, rc.markdown);
		} catch (err) {
			if (isFatal(err)) throw err; // not visible to this user, deleted…: link to the page, no anchor
		}
		this.headingsCache.set(id, h);
		return h;
	}

	private cacheHeadings(id: number, page: ApiPageDetail | PageContent): void {
		const raw = "rawHtml" in page ? page.rawHtml : (page.raw_html ?? page.html ?? "");
		this.headingsCache.set(id, pageHeadings(raw, page.markdown ?? undefined));
	}

	/** The addresses BookStack links can be written with: the configured one, and BookStack's own. */
	private linkBases(): string[] {
		const out = new Set([this.api.baseUrl]);
		if (this.appUrl) out.add(this.appUrl);
		for (const e of this.state.all()) {
			for (const a of e.assets ?? []) {
				const m = /^(https?:\/\/.+?)\/(?:uploads|attachments)\//.exec(a.url);
				if (m) {
					out.add(m[1]); // the URL BookStack gives its own files (APP_URL)
					return [...out];
				}
			}
		}
		return [...out];
	}

	/** BookStack form of the note links in `body` (after files were converted). */
	private linkRemote(e: Entry, body: string): Promise<ToRemoteResult> {
		return linksToRemote(body, {
			base: this.api.baseUrl,
			resolve: (lp) => this.resolveNote(lp, e.path),
			headings: (id) => this.headingsOf(id),
			ownHeadings: async () => (this.remoteAll.has(keyOf("page", e.id)) || this.headingsCache.has(e.id) ? this.headingsOf(e.id) : null),
			records: e.links,
			idOfSlug: (book, page) => this.pageSlugs.get(`${book}/${page}`) ?? null,
		});
	}

	/** What a note's links resolve to now (without converting anything). */
	private async linkDepsOf(path: string, body: string): Promise<LinkDep[]> {
		const deps: LinkDep[] = [];
		for (const l of findNoteLinks(body)) {
			if (l.linkpath === "") continue;
			const t = await this.resolveNote(l.linkpath, path);
			if (t) deps.push({ linkpath: l.linkpath, path: t.path, id: t.id });
			else if (l.form === "wiki" || /\.md$/i.test(l.linkpath)) deps.push({ linkpath: l.linkpath, path: null, id: null });
		}
		return deps;
	}

	/**
	 * Local markdown body for a BookStack page: its files and its links back to local form
	 * (exactly as written when we sent them). `e`: the page's entry (or what it will be).
	 */
	private async localBody(
		e: { id: number; path: string; links?: Entry["links"] },
		rc: PageContent,
		assets: AssetRecord[] | undefined,
	): Promise<{ body: string; links: Entry["links"]; unresolved: number[] }> {
		this.cacheHeadings(rc.id, rc);
		// a full-address link to a BookStack page: BookStack's own address may be needed to recognise it
		if (this.appUrl === undefined && /\]\(\s*<?https?:\/\/[^)\s>]+\/(?:link\/\d|books\/)/.test(rc.markdown)) {
			this.appUrl = (await this.api.systemBaseUrl()) ?? "";
		}
		// links first, on BookStack's text as it is: a link sent with an image as its text was recorded
		// with the image's BookStack address (files are converted after, in what is left)
		const r = await linksToLocal(rc.markdown, {
			bases: this.linkBases(),
			selfId: e.id,
			records: e.links,
			pathOf: (id) => this.linkableNote(id),
			idOfSlug: (book, page) => this.pageSlugs.get(`${book}/${page}`) ?? null,
			headings: (id) => this.headingsOf(id),
			link: (p, subpath, alias) => this.vault.noteLink(p, e.path, subpath, alias),
			targetOf: async (lp) => (await this.resolveNote(lp, e.path))?.path ?? null,
			selfPath: e.path,
		});
		// every link of the page, in order: what we sent (restored) and what BookStack added
		return { body: toLocalMarkdown(r.markdown, assets), links: r.records.length ? r.records : undefined, unresolved: r.unresolved };
	}

	/**
	 * The note a BookStack link to page `id` becomes a [[link]] to: only a note that is there,
	 * never one that would have to be created for it. The one rule for converting links and for
	 * deciding that a page linking to it must be pulled again (relink).
	 */
	private linkableNote(id: number): string | null {
		const t = this.state.get(keyOf("page", id));
		if (!t || (this.inTargets(t.path) && !this.localFor(t))) return null;
		return t.path;
	}

	/** After a pull: what the note now links to, in both directions. */
	private async recordPulledLinks(e: Entry, pulled: { body: string; links: Entry["links"]; unresolved: number[] }): Promise<void> {
		e.links = pulled.links;
		e.remoteUnresolved = pulled.unresolved.length ? pulled.unresolved : undefined;
		const deps = await this.linkDepsOf(e.path, pulled.body);
		e.linkDeps = deps.length ? deps : undefined;
		this.state.dirty = true;
	}

	/**
	 * The exact BookStack tags of an older entry are unknown until fetched once: without them,
	 * a tag like "getting started" (written getting_started) would go back as typed.
	 */
	private async knownTagNames(e: Entry): Promise<NonNullable<Entry["tagNames"]>> {
		if (e.tagNames === undefined) {
			const rc = await this.api.getPageContent(e.id);
			e.tagNames = rememberTags(rc.tags);
			this.state.dirty = true;
		}
		return e.tagNames;
	}

	/**
	 * mtime to record for a file whose content should hash to `expectedHash`. Stat first,
	 * read second: if the user saved in between, the hash differs and no mtime is recorded,
	 * which forces a full comparison next run (an edit is never hidden behind a stale mtime).
	 */
	private async verifiedMtime(path: string, expectedHash: string): Promise<number | undefined> {
		const st = await this.vault.stat(path);
		const text = await this.vault.read(path);
		return st && hashText(text) === expectedHash ? st.mtime : undefined;
	}

	/** Returns false when BookStack refused (or a refusal is held): the local version stays as is. */
	/**
	 * Send the note to its page. `expectedRev`: the BookStack revision this decision was made
	 * against — if the page was saved in BookStack since (a colleague, while this sync ran),
	 * nothing is sent: it is a conflict, asked at the next sync, never an overwrite. `null`: the
	 * caller has just checked it (not again). (Not `undefined`: that would mean "the default".)
	 */
	private async pushContent(e: Entry, expectedRev: string | null | undefined = e.rev): Promise<boolean> {
		if (expectedRev !== null && expectedRev !== undefined) {
			const now = pageRev(await this.api.getPage(e.id));
			if (now !== expectedRev) {
				this.blocked.add(e.path);
				this.report.warnings.push(`${e.path}: changed in BookStack while syncing — nothing sent; the next sync compares both versions`);
				return false;
			}
		}
		// Read fresh (stat before read): the baseline must describe exactly what was sent.
		const st = await this.vault.stat(e.path);
		const text = await this.vault.read(e.path);
		this.textCache.set(e.path, text);
		const sig = hashText(text);
		if (this.held("update", e.path, sig)) return false; // nothing is uploaded either
		const note = parseNote(text);
		const tags = noteTags(note, await this.knownTagNames(e));
		const attempt = await this.attempt("update", e.path, sig, async () => {
			const assets = await this.syncAssets(e, note.body);
			try {
				let linked = await this.linkRemote(e, assets.body);
				let page = await this.api.updatePage(e.id, { markdown: linked.markdown, tags });
				this.cacheHeadings(e.id, page);
				if (findNoteLinks(assets.body).some((l) => l.linkpath === "")) {
					// links to its own headings: BookStack has just given them their anchors
					const again = await this.linkRemote(e, assets.body);
					if (again.markdown !== linked.markdown) {
						linked = again;
						page = await this.api.updatePage(e.id, { markdown: linked.markdown });
						this.cacheHeadings(e.id, page);
					}
				}
				return { assets, page, linked };
			} catch (err) {
				await assets.rollback();
				throw err;
			}
		});
		if (!attempt.ok) return false;
		const { assets, page: res, linked } = attempt.value;
		await assets.commit();
		e.tagNames = rememberTags(tags);
		e.links = linked.records.length ? linked.records : undefined;
		e.linkDeps = linked.deps.length ? linked.deps : undefined;
		e.remoteUnresolved = undefined;
		this.setBaseline(e, sig, st?.mtime, pageRev(res), { markdown: linked.markdown, tags }, text);
		this.report.pushed++;
		this.log.info(`pushed ${e.path}`);
		return true;
	}

	private async pullContent(e: Entry, rc: PageContent, expectedLocalHash: string): Promise<boolean> {
		// Re-read right before writing: never clobber an edit made during this run.
		const current = await this.vault.read(e.path);
		if (hashText(current) !== expectedLocalHash) {
			this.report.warnings.push(`${e.path}: changed while syncing, will retry next run`);
			return false;
		}
		e.assets = await this.localizeAssets(e.id, e.path, rc.markdown, e.assets);
		const pulled = await this.localBody(e, rc, e.assets);
		// the note's own properties (other than tags) are kept as they are
		const text = this.inLocalFormat(pulled.body, rc.tags, current);
		// written only if the note is still what was read: downloads take time, and an edit saved
		// meanwhile must never be replaced
		if (!(await this.vault.replace(e.path, current, text))) {
			this.report.warnings.push(`${e.path}: changed while syncing, will retry next run`);
			return false;
		}
		this.textCache.set(e.path, text);
		const hash = hashText(text);
		e.tagNames = rememberTags(rc.tags);
		this.setBaseline(e, hash, await this.verifiedMtime(e.path, hash), rc.rev, rc, text);
		await this.recordPulledLinks(e, pulled);
		this.report.pulled++;
		this.log.info(`pulled ${e.path}`);
		return true;
	}

	// ============================================================= deletions

	private async executeDeletions(): Promise<void> {
		if (this.deletions.length === 0) return;
		const plan: PlannedDeletion[] = this.deletions.map((d) => ({
			side: d.side,
			type: d.entry.type,
			path: d.entry.path,
			// a shelf's books are among its descendants when their folders are in it: counted once
			count: 1 + this.state.descendants(d.entry.path).length + d.extraRemote.filter((b) => !isSameOrUnder(b.path, d.entry.path)).length,
		}));
		const total = plan.reduce((s, p) => s + p.count, 0);
		// The threshold is per sync, not per list: folders emptied during the run are deleted in a
		// second list, and both together must not slip under it. A whole shelf going away (e.g. a
		// synced folder missing or renamed while Obsidian was closed) always needs confirmation.
		if (
			this.opts.confirmAllDeletions ||
			this.deletedThisRun + total > this.opts.deletionGuard ||
			plan.some((p) => p.type === "bookshelf")
		) {
			const ok = await this.opts.confirmDeletions(plan, total);
			if (!ok) {
				this.report.skippedDeletions += total;
				this.report.warnings.push(`Deletion of ${total} item(s) was not confirmed — skipped (nothing deleted)`);
				return;
			}
		}
		this.deletedThisRun += total;
		for (const d of this.deletions) {
			const e = d.entry;
			const allExtras = d.extraRemote;
			await this.guarded(e.path, async () => {
				if (d.side === "remote") {
					if (d.extraRemote.length > 0) {
						const elsewhere = await this.booksOnOtherShelves(e.id);
						const keep = d.extraRemote.filter((b) => elsewhere.has(b.id));
						for (const b of keep) {
							this.report.warnings.push(`${b.path}: book kept in BookStack, it is also on another shelf`);
						}
						d.extraRemote = d.extraRemote.filter((b) => !elsewhere.has(b.id));
					}
					// The item itself first (for a shelf: the shelf before its books), so that a refusal
					// leaves BookStack exactly as it was.
					try {
						await this.deleteRemote(e);
					} catch (err) {
						if (!(err instanceof BookStackError && err.kind === "forbidden")) throw err;
						// Not allowed to delete it in BookStack. Two-way: the vault mirrors what this
						// user may change, so it is brought back (pulled again below) instead of
						// diverging. Push-only: nothing is pulled, it just stops being synced.
						for (const b of allExtras) {
							this.forgetTree(b);
							this.blocked.delete(b.path);
						}
						this.forgetTree(e);
						// its contents are restored in this same run, not one sync later
						this.blocked.delete(e.path);
						this.report.refused.push({
							path: e.path,
							op: "delete",
							message: this.canPull
								? this.retryingPostponed
									? "BookStack refused to delete it (no delete permission): it is restored from BookStack at the next sync"
									: "BookStack refused to delete it (no delete permission): it was restored from BookStack"
								: "BookStack refused to delete it (no delete permission): it is still in BookStack, and no longer synced with this vault",
						});
						return;
					}
					this.untrackRemoteTree(keyOf(e.type, e.id)); // the snapshot must not resurrect it
					this.report.deletedRemote++;
					for (const b of d.extraRemote) {
						try {
							await this.deleteRemote(b);
							this.report.deletedRemote++;
						} catch (err) {
							if (!(err instanceof BookStackError && err.kind === "forbidden")) throw err;
							this.report.refused.push({
								path: b.path,
								op: "delete",
								message:
									"BookStack deleted the shelf but refused to delete this book (no delete permission): the book is still in BookStack, outside any shelf",
							});
						}
						this.untrackRemoteTree(keyOf(b.type, b.id));
					}
				} else {
					if (await this.vault.stat(e.path)) await this.vault.trash(e.path);
					this.untrackLocalTree(e.path);
					this.report.deletedLocal++;
				}
				for (const b of allExtras) this.forgetTree(b); // kept books are unlinked, not deleted
				this.forgetTree(e);
				this.log.info(`deleted ${d.side} ${e.type} ${e.path}`);
			});
		}
	}

	/** Ids of books found on any shelf other than `shelfId` (all shelves, synced or not). */
	private async booksOnOtherShelves(shelfId: number): Promise<Set<number>> {
		const out = new Set<number>();
		for (const s of await this.api.listShelves()) {
			if (s.id === shelfId) continue;
			for (const b of (await this.api.getShelf(s.id)).books ?? []) out.add(b.id);
		}
		return out;
	}

	private async deleteRemote(e: Entry): Promise<void> {
		try {
			if (e.type === "page") await this.api.deletePage(e.id);
			else if (e.type === "chapter") await this.api.deleteChapter(e.id);
			else if (e.type === "book") await this.api.deleteBook(e.id);
			else await this.api.deleteShelf(e.id);
		} catch (err) {
			if (!(err instanceof BookStackError && err.kind === "not_found")) throw err;
		}
	}

	// ====================================================== remote → local

	private async createFromRemote(): Promise<void> {
		const nodes = Array.from(this.remote.values()).sort(
			(a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type] || a.name.localeCompare(b.name) || a.id - b.id,
		);
		for (const r of nodes) {
			if (this.state.get(r.key)) continue;
			let parentPath = "";
			if (r.type !== "bookshelf") {
				const pe = r.parent ? this.state.get(r.parent) : undefined;
				if (!pe || !this.local.has(pe.path) || this.isBlocked(pe.path) || !this.inTargets(pe.path)) continue;
				parentPath = pe.path;
			}
			const name = sanitizeName(r.name);
			const projected = joinPath(parentPath, name + extOf(r.type));
			await this.guarded(projected, () => this.pairOrPull(r, parentPath, name, projected));
		}
		// pages that differed: compared again now that every page is paired (their links to
		// pages paired after them read the same on both sides now)
		this.pairsDone = true;
		for (const { r, l } of this.pendingPairs.splice(0)) await this.guarded(l.path, () => this.pair(r, l));
	}

	/** Pairs whose content differed while other pages were still being paired (see createFromRemote). */
	private pendingPairs: { r: RemoteNode; l: LocalNode }[] = [];
	private pairsDone = false;

	/**
	 * The files of a BookStack page that the note being paired already has (same bytes): recorded
	 * as that file, so they are neither downloaded again ("photo 1.png") nor uploaded again, and
	 * the two versions compare as equal. Never ours to delete in BookStack (owned: false).
	 */
	private async matchFiles(notePath: string, text: string, markdown: string): Promise<AssetRecord[] | undefined> {
		const refs = findRemoteAssetRefs(markdown);
		if (refs.length === 0) return undefined;
		const local = new Map<string, { path: string; token: string; link: string }>();
		for (const ref of findAssetRefs(parseNote(text).body)) {
			const p = await this.vault.resolveLink(ref.linkpath, notePath);
			if (!p || /\.md$/i.test(p) || (await this.vault.stat(p))?.kind !== "file") continue;
			const h = hashBytes(await this.vault.readBinary(p));
			if (!local.has(h)) local.set(h, { path: p, token: ref.token, link: ref.linkpath });
		}
		if (local.size === 0) return undefined;
		const out: AssetRecord[] = [];
		for (const ref of refs) {
			try {
				let id: number;
				let data: Uint8Array;
				if (ref.kind === "image") {
					const img = await this.api.findImageByPath(ref.imagePath!);
					if (!img) continue;
					id = img.id;
					data = await this.api.downloadImage(img.id);
				} else {
					const att = await this.api.getAttachment(ref.attachmentId!);
					if (att.external || !att.content) continue;
					id = att.id;
					data = base64ToBytes(att.content);
				}
				const hash = hashBytes(data);
				const f = local.get(hash);
				if (!f) continue;
				const st = await this.vault.stat(f.path);
				out.push({ path: f.path, kind: ref.kind, id, url: ref.url, token: f.token, link: f.link, mtime: st?.mtime, hash, owned: false });
			} catch (err) {
				if (isFatal(err)) throw err; // not visible, gone…: compared as it is
			}
		}
		return out.length ? out : undefined;
	}

	/** Unlinked notes by the page ID their `bookstack` property names (setting on), built once per run. */
	private unlinkedById: Map<number, string[]> | null = null;

	private async noteCarrying(id: number): Promise<LocalNode | undefined> {
		if (!this.unlinkedById) {
			this.unlinkedById = new Map();
			for (const n of this.local.values()) {
				if (n.role !== "page" || this.state.getByPath(n.path)) continue;
				const t = await this.readIfThere(n.path);
				const nid = t === null ? null : noteIdOf(t);
				if (nid !== null) this.unlinkedById.set(nid, [...(this.unlinkedById.get(nid) ?? []), n.path]);
			}
		}
		const paths = (this.unlinkedById.get(id) ?? []).filter((p) => !this.state.getByPath(p) && !this.blocked.has(p));
		return paths.length === 1 ? this.local.get(paths[0]) : undefined;
	}

	private async pairOrPull(r: RemoteNode, parentPath: string, name: string, projected: string): Promise<void> {
		if (r.type === "page" && this.opts.idProperty) {
			// the sync data does not know this page, but a note says it is that page: certain pairing
			const carrying = await this.noteCarrying(r.id);
			if (carrying) {
				await this.pair(r, carrying);
				const e = this.state.get(r.key);
				if (e && e.path !== projected) {
					// found elsewhere or under another name: where the user keeps the note wins
					// (renamed/moved there outside Obsidian) — BookStack follows, in this same sync
					e.syncedPath = projected;
					e.parent = r.parent;
					this.state.dirty = true;
					await this.guarded(e.path, async () => {
						await this.reconcileStructure(e, r);
					});
				}
				return;
			}
		}
		// the same item under the name earlier versions gave it ("#" kept): paired, renamed later
		const legacy = joinPath(parentPath, legacySanitizeName(r.name) + extOf(r.type));
		const existingPath = this.localLower.get(projected.toLowerCase()) ?? (legacy !== projected ? this.localLower.get(legacy.toLowerCase()) : undefined);
		const existing = existingPath ? this.local.get(existingPath) : undefined;
		if (existing && !this.state.getByPath(existing.path) && existing.role === r.type && !this.blocked.has(existing.path)) {
			await this.pair(r, existing);
			return;
		}
		if (!this.canPull) return;
		let target = projected;
		if (r.type === "bookshelf") {
			if (existing) return; // occupied by something else; never rename the user's target
		} else if (existing || this.takenLower(projected.toLowerCase())) {
			target = uniquePath(parentPath, name, extOf(r.type), (p) => this.takenLower(p));
		}
		if (r.type === "page") {
			const rc = await this.api.getPageContent(r.id);
			const assets = await this.localizeAssets(r.id, target, rc.markdown, undefined);
			const pulled = await this.localBody({ id: r.id, path: target }, rc, assets);
			const text = renderNote(pulled.body, rc.tags);
			await this.vault.create(target, text);
			const hash = hashText(text);
			const mtime = await this.verifiedMtime(target, hash);
			this.trackLocal(target, "file", mtime ?? 0);
			this.textCache.set(target, text);
			const e = this.link(r, target, { rev: rc.rev, hash, mtime, name: rc.name, remote: rc });
			e.assets = assets;
			e.tagNames = rememberTags(rc.tags);
			e.vhash = visibleHash(text);
			await this.recordPulledLinks(e, pulled);
		} else {
			await this.vault.mkdir(target);
			this.trackLocal(target, "folder", 0);
			this.link(r, target);
		}
		this.report.createdLocal++;
		this.log.info(`created local ${target}`);
	}

	/** An unlinked local item sits exactly where an unlinked remote item would go. */
	private async pair(r: RemoteNode, l: LocalNode): Promise<void> {
		this.blocked.add(l.path); // never also create it remotely in this run
		if (r.type !== "page") {
			this.link(r, l.path);
			this.blocked.delete(l.path);
			this.report.linked++;
			return;
		}
		const text = await this.readText(l.path);
		const rc = await this.api.getPageContent(r.id);
		const assets = await this.matchFiles(l.path, text, rc.markdown);
		const pulled = await this.localBody({ id: r.id, path: l.path }, rc, assets);
		if (sameContent(text, pulled.body, rc.tags)) {
			const linked = this.link(r, l.path, {
				rev: rc.rev,
				hash: hashText(text),
				mtime: l.mtime,
				name: rc.name,
				remote: rc,
			});
			linked.tagNames = rememberTags(rc.tags);
			linked.vhash = visibleHash(text);
			linked.assets = assets;
			await this.recordPulledLinks(linked, pulled);
			this.blocked.delete(l.path);
			this.report.linked++;
			const e = this.state.get(r.key)!;
			if (this.canPush && (await this.assetsDirty(e, text))) await this.pushContent(e);
			return;
		}
		if (!this.pairsDone) {
			this.pendingPairs.push({ r, l }); // stays blocked: never created in BookStack meanwhile
			return;
		}
		if (this.opts.direction !== "both") {
			// one-way: the side mirrored wins, nothing to choose
			const e = this.link(r, l.path, { rev: "first-sync", hash: "first-sync", mtime: undefined, name: rc.name });
			e.assets = assets;
			this.blocked.delete(l.path);
			await this.mirrorOneWay(e, rc, hashText(text), l.mtime);
			return;
		}
		const choice = await this.opts.resolveConflict({
			path: l.path,
			type: "page",
			reason: "first-sync",
			localText: text,
			remoteText: this.inLocalFormat(pulled.body, rc.tags, text),
		});
		if (choice === "skip") {
			this.report.conflicts++;
			return;
		}
		// Baseline that makes both sides look changed: if applying the choice is interrupted,
		// the next run asks again instead of silently picking a side.
		const e = this.link(r, l.path, { rev: "first-sync", hash: "first-sync", mtime: undefined, name: rc.name });
		e.assets = assets; // the files both sides already have: neither uploaded nor downloaded again
		this.blocked.delete(l.path);
		await this.applyChoice(e, choice, rc, hashText(text), l.mtime);
	}

	private link(
		r: RemoteNode,
		path: string,
		page?: { rev: string; hash: string; mtime: number | undefined; name: string; remote?: { markdown: string; tags: ApiTag[] } },
	): Entry {
		const e = this.state.add({
			type: r.type,
			id: r.id,
			path,
			syncedPath: path,
			name: page?.name ?? r.name,
			parent: r.parent,
			rev: page?.rev,
			hash: page?.hash,
			mtime: page?.mtime,
		});
		if (page?.remote) this.rememberRemote(e, page.remote.markdown, page.remote.tags);
		return e;
	}

	// ====================================================== local → remote

	private async createFromLocal(): Promise<void> {
		if (!this.canPush) return;
		const nodes = Array.from(this.local.values())
			.filter((n) => n.role === "bookshelf" || n.role === "book" || n.role === "chapter" || n.role === "page")
			.sort((a, b) => depth(a.path) - depth(b.path) || a.path.localeCompare(b.path));
		for (const n of nodes) {
			if (this.state.getByPath(n.path) || this.isBlocked(n.path)) continue;
			await this.guarded(n.path, () => this.pushNew(n));
		}
	}

	private async pushNew(n: LocalNode): Promise<void> {
		const type = n.role as ItemType;
		const name = remoteNameOf(localNameOf(n.path));
		let parent: Entry | undefined;
		if (type !== "bookshelf") {
			const pe = this.parentEntryOfPath(n.path);
			if (!pe) {
				// its folder is not in BookStack (refused or failed earlier): say so for this item too
				this.report.notSynced.push({ path: n.path, reason: "its folder is not in BookStack (see that folder's problem)" });
				return;
			}
			const book = pe.type === "book" ? pe : pe.type === "chapter" ? this.parentEntryOfPath(pe.path) : undefined;
			if (book && book.pendingShelf) {
				// never fill a book that is not (yet) on its shelf
				this.report.notSynced.push({
					path: n.path,
					reason: "its book is not on the shelf in BookStack (see the book folder's problem)",
				});
				return;
			}
			parent = pe;
		}
		if (type === "bookshelf") {
			const res = await this.attempt("create-shelf", n.path, n.path, () => this.api.createShelf(name));
			if (!res.ok) return;
			this.linkNew("bookshelf", res.value.id, res.value.name, n.path, undefined);
		} else if (type === "book") {
			// shelving was refused before: do not create (and delete) the book again and again
			if (this.held("shelve-book", n.path, n.path)) return;
			const res = await this.attempt("create-book", n.path, n.path, () => this.api.createBook(name));
			if (!res.ok) return;
			const b = res.value;
			// Link (and persist) BEFORE shelving: if we crash, the next run finishes it instead of
			// creating another, invisible, unshelved copy.
			const e = this.linkNew("book", b.id, b.name, n.path, keyOf("bookshelf", parent!.id));
			e.pendingShelf = true;
			await this.checkpoint(true);
			const shelved = await this.attempt("shelve-book", n.path, n.path, () => this.api.addBookToShelf(parent!.id, b.id));
			if (!shelved.ok) {
				// Not allowed to edit the shelf: never leave a stray book outside it. Remove it again;
				// the folder stays local only (reported). If even that is refused, keep it linked as
				// pending so it is never created twice.
				try {
					await this.api.deleteBook(b.id);
					this.state.remove(e);
				} catch (err) {
					if (isFatal(err)) throw err;
					// could not even remove it: keep it linked (never created twice), say what is left
					this.reportUnshelved(n.path, b.name);
				}
				return;
			}
			delete e.pendingShelf;
			this.state.dirty = true;
		} else if (type === "chapter") {
			if (parent!.type !== "book") return;
			const res = await this.attempt("create-chapter", n.path, n.path, () => this.api.createChapter(parent!.id, name));
			if (!res.ok) return;
			this.linkNew("chapter", res.value.id, res.value.name, n.path, keyOf("book", parent!.id));
		} else {
			const text = await this.readText(n.path);
			const note = parseNote(text);
			if (this.opts.idProperty) {
				const claimedId = noteIdOf(text);
				const owner = claimedId !== null ? this.state.get(keyOf("page", claimedId)) : undefined;
				if (owner && owner.path !== n.path) {
					// a copy of a synced note: it becomes its own page (its property gets the new ID)
					this.report.warnings.push(`${n.path}: has the BookStack ID of "${owner.path}" (a copy?) — created as a new page`);
				}
			}
			const where = parent!.type === "chapter" ? { chapter_id: parent!.id } : { book_id: parent!.id };
			const created = await this.attempt("create-page", n.path, hashText(text), () =>
				this.api.createPage(where, name, note.body, note.tags),
			);
			if (!created.ok) return;
			const p = created.value;
			const e = this.linkNew("page", p.id, p.name, n.path, keyOf(parent!.type, parent!.id));
			e.rev = pageRev(p);
			e.hash = hashText(text);
			e.mtime = n.mtime;
			this.rememberRemote(e, note.body, note.tags);
			e.tagNames = rememberTags(note.tags);
			e.vhash = visibleHash(text);
			this.cacheHeadings(p.id, p);
			if (findAssetRefs(note.body).length > 0 || findNoteLinks(note.body).length > 0) {
				// the page must exist before files can be attached to it, or links point to its headings.
				// Until they are in, the page is NOT in sync: saved as pending, so an interruption or an
				// error here leads to a full push next time (never raw ![[…]] / [[…]] left in BookStack)
				const synced = e.hash;
				const syncedMtime = e.mtime;
				const syncedVhash = e.vhash;
				e.hash = "unsynced";
				e.mtime = undefined;
				e.vhash = undefined; // or "only properties changed" would take it for sent
				await this.checkpoint(true);
				const upd = await this.attempt("update", n.path, synced, async () => {
					const assets = await this.syncAssets(e, note.body);
					const linked = await this.linkRemote(e, assets.body);
					if (linked.markdown === note.body) return { assets, linked, page: undefined };
					try {
						const page = await this.api.updatePage(p.id, { markdown: linked.markdown });
						this.cacheHeadings(p.id, page);
						return { assets, linked, page };
					} catch (err) {
						await assets.rollback();
						throw err;
					}
				});
				if (upd.ok) {
					const { assets, linked, page } = upd.value;
					await assets.commit();
					e.hash = synced;
					e.mtime = syncedMtime;
					e.vhash = syncedVhash;
					e.links = linked.records.length ? linked.records : undefined;
					e.linkDeps = linked.deps.length ? linked.deps : undefined;
					if (page) {
						e.rev = pageRev(page);
						this.rememberRemote(e, linked.markdown, note.tags);
					}
				}
				// else: BookStack refused adding the files and links — it stays pending (see above)
			}
		}
		this.report.createdRemote++;
		this.log.info(`created remote ${type} for ${n.path}`);
	}

	private linkNew(type: ItemType, id: number, name: string, path: string, parent: string | undefined): Entry {
		this.remoteAll.add(keyOf(type, id)); // exists in BookStack from now on (links may point to it)
		return this.state.add({ type, id, path, syncedPath: path, name, parent });
	}
}

/**
 * File name for a downloaded file that is safe both on disk and inside a [[wikilink]]
 * (`#`, `^`, `[`, `]`, `|` have special meaning in links).
 */
export function wikilinkSafeFileName(name: string): string {
	const dot = name.lastIndexOf(".");
	const stem = dot > 0 ? name.slice(0, dot) : name;
	const ext = dot > 0 ? name.slice(dot).replace(/[^A-Za-z0-9.]/g, "") : "";
	return sanitizeName(stem.replace(/[#^[\]|]/g, "_")) + ext;
}

export async function runSync(opts: EngineOptions): Promise<SyncReport> {
	return new SyncEngine(opts).run();
}
