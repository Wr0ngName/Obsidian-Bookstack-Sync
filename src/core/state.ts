/**
 * Persistent sync state: one Entry per linked (BookStack item ⇄ vault path) pair,
 * holding the baseline observed at the last successful sync of that item.
 *
 * Change detection is three-way and never compares clocks across machines:
 *   local changed  ⇔ hash(local text) ≠ entry.hash          (pages)
 *                    basename/parent of path ≠ baseline      (structure)
 *   remote changed ⇔ page rev (updated_at#revision_count) ≠ entry.rev
 *                    remote name/parent ≠ entry.name/parent
 */
import { AssetRecord, fileToken, isMarkdownToken } from "./assets";
import { basename, dirname, normalizeEnginePath, normalizePath, rebase } from "./names";

export type ItemType = "bookshelf" | "book" | "chapter" | "page";
export const TYPE_ORDER: Record<ItemType, number> = { bookshelf: 0, book: 1, chapter: 2, page: 3 };

export const keyOf = (type: ItemType, id: number): string => `${type}:${id}`;

export interface Entry {
	type: ItemType;
	id: number;
	/** Current local path (follows local renames reported by the vault). */
	path: string;
	/** Local path at the last sync of this item. */
	syncedPath: string;
	/** Remote name at last sync. */
	name: string;
	/** Key of the remote parent at last sync (undefined for shelves). */
	parent?: string;
	/** Pages: remote revision marker at last sync. */
	rev?: string;
	/** Pages: hash of the local note at last sync. */
	hash?: string;
	/** Pages: local mtime at last sync (fast path to skip reading unchanged files). */
	mtime?: number;
	/**
	 * Pages, push only: a BookStack revision already reported as "changed in BookStack, not
	 * downloaded" — not fetched again while in push only. Not a baseline: in pull or two-way
	 * mode that change is still downloaded.
	 */
	seenRev?: string;
	/** Pages: identity of the remote content (markdown + exact tags) at last sync. */
	rhash?: string;
	/**
	 * Pages: the same, with every link to a BookStack page reduced to the page it goes to (its
	 * text left out): a note whose only change is a link rewritten by Obsidian (a linked note
	 * renamed) is recognised as unchanged for BookStack.
	 */
	lhash?: string;
	/** Pages: files embedded/linked by the note and uploaded to BookStack. */
	assets?: AssetRecord[];
	/** Pages: exact BookStack tags by their Obsidian spelling (lower-case), so they round-trip unchanged. */
	tagNames?: Record<string, { name: string; value: string }>;
	/** Pages: hash of what the note shows BookStack (text + tags) at last sync; other properties excluded. */
	vhash?: string;
	/** Pages, setting "Keep the BookStack ID in each note": the note's mtime when its ID property was last verified. */
	idChecked?: number;
	/** Pages: note links converted at the last sync (local token ⇄ BookStack text), for exact round trips. */
	links?: { local: string; remote: string }[];
	/** Pages: what the note's links resolved to at the last sync (a change calls for a re-push). */
	linkDeps?: { linkpath: string; path: string | null; id: number | null }[];
	/** Pages: pages the BookStack text links to that were not synced at the last pull. */
	remoteUnresolved?: number[];
	/** A case-only rename in progress (via a temporary name): finished by the next run if interrupted. */
	pendingRename?: { tmp: string; to: string };
	/** Books: created by us, not yet confirmed on their shelf (`parent`). Retried every run. */
	pendingShelf?: boolean;
	/** Set on entries migrated from v1 until their first reconciliation (epoch ms of v1 lastSynced). */
	legacySyncedAt?: number;
}

export interface RenameHint {
	from: string;
	to: string;
}

/** An action BookStack refused (HTTP 403): not retried in the background until the item changes. */
export interface Refusal {
	op: RefusalOp;
	/** engine path of the item */
	path: string;
	/** fingerprint of the item when refused (content hash or path) */
	sig: string;
	message: string;
	at: string;
}

export type RefusalOp =
	| "update"
	| "create-page"
	| "create-chapter"
	| "create-book"
	| "create-shelf"
	| "shelve-book"
	| "rename"
	| "move";

export interface StateData {
	version: 2;
	entries: Entry[];
	hints: RenameHint[];
	lastSuccess?: string;
	refusals?: Refusal[];
	/**
	 * This sync data was made on another device (adopted: shared by an earlier version, or copied
	 * by a sync tool): until a sync completes here, a note missing in this vault may just not have
	 * arrived yet — never taken for deleted.
	 */
	fromAnotherDevice?: boolean;
	/** Files uploaded for an update that then failed, not removed yet (removed by the next sync). */
	orphans?: { kind: "image" | "file"; id: number }[];
	/** Notes Obsidian saw disappear / appear since the last sync (path → epoch ms): see noteVanished. */
	vanished?: Record<string, number>;
	appeared?: Record<string, number>;
}

export const LEGACY_NAME = "\u0000legacy";

const refusalKey = (op: string, path: string) => `${op}\u0000${path}`;

export class StateStore {
	private byKey = new Map<string, Entry>();
	private byPath = new Map<string, Entry>();
	hints: RenameHint[] = [];
	/** See StateData.fromAnotherDevice: cleared once a sync completes on this device. */
	fromAnotherDevice = false;
	/** Uploaded files no page uses (their update failed, and so did their removal): removed by the next sync. */
	orphans: { kind: "image" | "file"; id: number }[] = [];
	lastSuccess?: string;
	readonly refusals = new Map<string, Refusal>();
	/**
	 * When Obsidian saw notes disappear (deleted, or moved by another program) and appear: a
	 * move made outside Obsidian is a disappearance and an appearance at the same moment, a
	 * deletion is not. Consumed by the next sync.
	 */
	vanished = new Map<string, number>();
	appeared = new Map<string, number>();
	dirty = false;

	constructor(data?: StateData) {
		if (data) {
			for (const e of data.entries) this.add(e);
			this.hints = [...(data.hints ?? [])];
			this.fromAnotherDevice = data.fromAnotherDevice === true;
			this.orphans = (data.orphans ?? []).filter((o) => o && (o.kind === "image" || o.kind === "file") && typeof o.id === "number");
			this.lastSuccess = data.lastSuccess;
			for (const [k, v] of Object.entries(data.vanished ?? {})) if (typeof v === "number") this.vanished.set(k, v);
			for (const [k, v] of Object.entries(data.appeared ?? {})) if (typeof v === "number") this.appeared.set(k, v);
			for (const r of data.refusals ?? []) {
				if (r && typeof r.path === "string" && typeof r.op === "string") this.refusals.set(refusalKey(r.op, r.path), r);
			}
		}
		this.dirty = false;
	}

	getRefusal(op: RefusalOp, path: string): Refusal | undefined {
		return this.refusals.get(refusalKey(op, path));
	}
	setRefusal(r: Refusal): void {
		this.refusals.set(refusalKey(r.op, r.path), r);
		this.dirty = true;
	}
	clearRefusal(op: RefusalOp, path: string): void {
		if (this.refusals.delete(refusalKey(op, path))) this.dirty = true;
	}
	/** Refusals recorded for exactly this item (not for items below a folder). */
	refusalsFor(path: string): Refusal[] {
		return Array.from(this.refusals.values()).filter((r) => r.path === path);
	}

	get size(): number {
		return this.byKey.size;
	}
	all(): Entry[] {
		return Array.from(this.byKey.values());
	}
	get(key: string): Entry | undefined {
		return this.byKey.get(key);
	}
	getByPath(path: string): Entry | undefined {
		return this.byPath.get(path);
	}
	keyOf(e: Entry): string {
		return keyOf(e.type, e.id);
	}

	/** Adds or replaces the entry for a key; an entry holding the same path is unlinked first. */
	add(e: Entry): Entry {
		const key = keyOf(e.type, e.id);
		const prev = this.byKey.get(key);
		if (prev) this.byPath.delete(prev.path);
		const clash = this.byPath.get(e.path);
		if (clash && keyOf(clash.type, clash.id) !== key) this.remove(clash);
		this.byKey.set(key, e);
		this.byPath.set(e.path, e);
		this.dirty = true;
		return e;
	}

	remove(e: Entry): void {
		const key = keyOf(e.type, e.id);
		if (this.byKey.get(key) === e) this.byKey.delete(key);
		if (this.byPath.get(e.path) === e) this.byPath.delete(e.path);
		this.dirty = true;
	}

	setPath(e: Entry, path: string): void {
		if (e.path === path) return;
		if (this.byPath.get(e.path) === e) this.byPath.delete(e.path);
		e.path = path;
		const clash = this.byPath.get(path);
		if (clash && clash !== e) this.remove(clash);
		this.byPath.set(path, e);
		this.dirty = true;
	}

	/** Entries located under `path` (excluding the item at `path`). */
	descendants(path: string): Entry[] {
		const prefix = path + "/";
		return this.all().filter((e) => e.path.startsWith(prefix));
	}

	/** Rewrite current paths of an item and everything below it. */
	relocate(from: string, to: string): void {
		if (from === to) return;
		const moved = this.all()
			.map((e) => ({ e, p: rebase(e.path, from, to) }))
			.filter((x): x is { e: Entry; p: string } => x.p !== null);
		for (const { e } of moved) if (this.byPath.get(e.path) === e) this.byPath.delete(e.path);
		for (const { e, p } of moved) {
			e.path = p;
			const clash = this.byPath.get(p);
			if (clash && clash !== e) this.remove(clash);
			this.byPath.set(p, e);
		}
		if (moved.length) this.dirty = true;
		// a refusal follows its item (shown on the note at its new place; retried there, as the
		// signature includes the old path)
		for (const [k, r] of Array.from(this.refusals)) {
			const p = rebase(r.path, from, to);
			if (p === null || p === r.path) continue;
			this.refusals.delete(k);
			this.refusals.set(refusalKey(r.op, p), { ...r, path: p });
			this.dirty = true;
		}
	}

	/** Rewrite baseline paths too — used after the engine itself moved things on disk. */
	relocateSynced(from: string, to: string): void {
		for (const e of this.all()) {
			const p = rebase(e.syncedPath, from, to);
			if (p !== null) e.syncedPath = p;
		}
		this.dirty = true;
	}

	/**
	 * A file or folder was moved/renamed in the vault: embedded files recorded under it follow.
	 * Paths are engine paths ("/…" for files outside the sync folder).
	 */
	relocateAssets(from: string, to: string): void {
		from = normalizeEnginePath(from);
		to = normalizeEnginePath(to);
		if (from === to) return;
		for (const e of this.byKey.values()) {
			for (const a of e.assets ?? []) {
				if (a.path === "") continue;
				const p = rebase(a.path, from, to);
				if (p !== null) {
					const oldName = a.path.split("/").pop() ?? "";
					const newName = p.split("/").pop() ?? "";
					// a.link is the full vault path of a downloaded file: same path, other prefix (sync folder)
					const inVault = (x: string) => x.replace(/^\/+/, "");
					if (a.owned === false && a.link !== undefined && a.link.endsWith(inVault(a.path))) {
						// a file we downloaded (linked by its full path): its link follows the move
						a.link = a.link.slice(0, a.link.length - inVault(a.path).length) + inVault(p);
						a.token = fileToken(a.kind, a.link, isMarkdownToken(a.token));
					} else if (oldName !== newName && oldName !== "") {
						// Obsidian rewrites links to a renamed file: so does the record (pull mapping)
						a.token = a.token.split(oldName).join(newName);
						if (a.link !== undefined) a.link = a.link.split(oldName).join(newName);
					}
					a.path = p;
					delete a.missing;
					this.dirty = true;
				}
			}
		}
	}

	addHint(from: string, to: string): void {
		this.hints.push({ from: normalizeEnginePath(from), to: normalizeEnginePath(to) });
		this.dirty = true;
	}

	/** Obsidian reports a note gone (`at`: epoch ms). The list is bounded: the oldest are forgotten. */
	noteVanished(path: string, at: number): void {
		remember(this.vanished, normalizeEnginePath(path), at);
		this.dirty = true;
	}
	noteAppeared(path: string, at: number): void {
		remember(this.appeared, normalizeEnginePath(path), at);
		this.dirty = true;
	}
	/** After a sync looked at them. */
	clearSeen(): void {
		if (this.vanished.size || this.appeared.size) this.dirty = true;
		this.vanished.clear();
		this.appeared.clear();
	}

	/** Apply queued vault renames to current paths. Returns number applied. */
	applyHints(): number {
		const hints = this.hints;
		this.hints = [];
		for (const h of hints) this.relocate(h.from, h.to);
		if (hints.length) this.dirty = true;
		return hints.length;
	}

	toJSON(): StateData {
		return {
			version: 2,
			entries: this.all().sort((a, b) => a.path.localeCompare(b.path)),
			hints: this.hints,
			lastSuccess: this.lastSuccess,
			refusals: Array.from(this.refusals.values()),
			...(this.orphans.length ? { orphans: this.orphans } : {}),
			...(this.fromAnotherDevice ? { fromAnotherDevice: true } : {}),
			...(this.vanished.size ? { vanished: Object.fromEntries(this.vanished) } : {}),
			...(this.appeared.size ? { appeared: Object.fromEntries(this.appeared) } : {}),
		};
	}
}

// ---------------------------------------------------------------- loading

interface V1Local {
	path: string;
	lastSynced?: string;
	lastModified?: string;
}
interface V1Remote {
	type: string;
	id: number;
	name: string;
	shelfId?: number;
	bookId?: number;
	chapterId?: number;
}
interface V1Data {
	local?: V1Local[];
	remote?: V1Remote[];
	mapping?: { type: string; id: number; path: string }[];
}

function parseV1Date(s: string | undefined): number {
	if (!s) return 0;
	// v1 stored Date.toString(): "Sun Sep 08 2024 13:53:37 GMT+0200 (localised zone name)"
	const t = Date.parse(s.replace(/\s*\(.*\)\s*$/, ""));
	return Number.isNaN(t) ? 0 : t;
}

function isItemType(t: string): t is ItemType {
	return t === "bookshelf" || t === "book" || t === "chapter" || t === "page";
}

/**
 * Convert the v1 database. Only mappings whose local AND remote records exist are
 * kept; anything inconsistent is dropped (it will be re-paired by path or created),
 * so a corrupted v1 file can never cause deletions.
 */
export function migrateV1(v1: V1Data): StateData {
	const locals = new Map((v1.local ?? []).filter((l) => l && typeof l.path === "string").map((l) => [l.path, l]));
	const remotes = new Map(
		(v1.remote ?? []).filter((r) => r && isItemType(r.type)).map((r) => [keyOf(r.type as ItemType, r.id), r]),
	);
	const usedPaths = new Set<string>();
	const usedKeys = new Set<string>();
	const entries: Entry[] = [];

	for (const m of v1.mapping ?? []) {
		if (!m || !isItemType(m.type) || typeof m.id !== "number" || typeof m.path !== "string") continue;
		const key = keyOf(m.type, m.id);
		const path = normalizePath(m.path);
		const local = locals.get(m.path);
		const remote = remotes.get(key);
		if (!local || !remote || usedKeys.has(key) || usedPaths.has(path) || path === "") continue;
		usedKeys.add(key);
		usedPaths.add(path);
		let parent: string | undefined;
		if (m.type === "page") parent = remote.chapterId ? keyOf("chapter", remote.chapterId) : remote.bookId ? keyOf("book", remote.bookId) : undefined;
		else if (m.type === "chapter") parent = remote.bookId ? keyOf("book", remote.bookId) : undefined;
		else if (m.type === "book") parent = remote.shelfId ? keyOf("bookshelf", remote.shelfId) : undefined;
		entries.push({
			type: m.type,
			id: m.id,
			path,
			syncedPath: path,
			name: remote.name ?? LEGACY_NAME,
			parent,
			legacySyncedAt: parseV1Date(local.lastSynced),
		});
	}
	return { version: 2, entries, hints: [] };
}

export interface LoadResult {
	state: StateStore;
	migratedFrom?: 1;
	/** Set when the file existed but could not be parsed; caller should back it up. */
	corrupt?: boolean;
}

export function loadState(raw: string | null): LoadResult {
	if (raw === null || raw.trim() === "") return { state: new StateStore() };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { state: new StateStore(), corrupt: true };
	}
	const obj = parsed as Partial<StateData> & V1Data;
	if (obj && obj.version === 2 && Array.isArray(obj.entries)) {
		const valid = obj.entries.filter(
			(e) => e && isItemType(e.type) && typeof e.id === "number" && typeof e.path === "string" && e.path !== "",
		);
		for (const e of valid) {
			e.path = normalizeEnginePath(e.path);
			e.syncedPath = normalizeEnginePath(e.syncedPath ?? e.path);
		}
		return {
			state: new StateStore({
				version: 2,
				entries: valid,
				hints: obj.hints ?? [],
				lastSuccess: obj.lastSuccess,
				refusals: Array.isArray(obj.refusals) ? obj.refusals : [],
				orphans: Array.isArray(obj.orphans) ? obj.orphans : undefined,
				fromAnotherDevice: obj.fromAnotherDevice === true,
				vanished: isRecord(obj.vanished) ? obj.vanished : undefined,
				appeared: isRecord(obj.appeared) ? obj.appeared : undefined,
			}),
		};
	}
	if (obj && (Array.isArray(obj.mapping) || Array.isArray(obj.local))) {
		const s = new StateStore(migrateV1(obj));
		s.dirty = true;
		return { state: s, migratedFrom: 1 };
	}
	return { state: new StateStore(), corrupt: true };
}

export { basename, dirname };

const MAX_SEEN = 5000;

function remember(m: Map<string, number>, path: string, at: number): void {
	m.delete(path);
	m.set(path, at);
	while (m.size > MAX_SEEN) m.delete(m.keys().next().value as string);
}

function isRecord(x: unknown): x is Record<string, number> {
	return typeof x === "object" && x !== null && !Array.isArray(x);
}
