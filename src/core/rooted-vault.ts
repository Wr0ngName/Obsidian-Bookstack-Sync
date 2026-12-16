/**
 * Where the shelves are: the engine always works with paths that start with the shelf's name
 * ("Shelf/Book/Note.md"), so its logic and the persisted state are independent of where the
 * shelf folders sit in the vault. By default a shelf folder is in the sync folder; a shelf can
 * also be placed in another folder of the vault (its "location"). Files outside every shelf
 * (e.g. images in a vault-wide attachment folder) are represented as "/" + their vault path.
 */
import { VaultAdapter, VaultEntry } from "./vault";

/** Canonical form of a sync-folder setting ("" = vault root). Null if invalid. */
export function normalizeRoot(input: string | undefined | null): string | null {
	const raw = String(input ?? "")
		.replace(/\\/g, "/")
		.trim();
	const segs = raw.split("/").filter((s) => s !== "");
	for (const s of segs) {
		if (s === "." || s === ".." || s.startsWith(".")) return null; // no relative or hidden segments
		if (s !== s.trim()) return null;
	}
	return segs.join("/");
}

const join = (parent: string, name: string) => (parent === "" ? name : `${parent}/${name}`);
/** The folder a vault path is in ("" = vault root). */
export const parentFolder = (path: string) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");

/**
 * The sync folder, and the shelves placed elsewhere: shelf name → the folder their shelf folder
 * is in ("" = vault root). A shelf not listed is in the sync folder.
 */
export class Layout {
	readonly places: Map<string, string>;

	constructor(
		readonly root: string,
		places: Record<string, string> | Map<string, string> = {},
	) {
		this.places = new Map(places instanceof Map ? places : Object.entries(places));
	}

	/** The vault folder of a shelf. */
	shelfFolder(shelf: string): string {
		return join(this.places.get(shelf) ?? this.root, shelf);
	}

	/** The folder a shelf folder is in: the sync folder, or its own location. */
	parentOf(shelf: string): string {
		return this.places.get(shelf) ?? this.root;
	}

	toEngine(vaultPath: string): string {
		for (const shelf of this.places.keys()) {
			const f = this.shelfFolder(shelf);
			if (vaultPath === f || vaultPath.startsWith(f + "/")) return shelf + vaultPath.slice(f.length);
		}
		let rel: string;
		if (this.root === "") rel = vaultPath;
		else if (vaultPath === this.root) return "";
		else if (vaultPath.startsWith(this.root + "/")) rel = vaultPath.slice(this.root.length + 1);
		else return "/" + vaultPath;
		// a folder of the sync folder named like a shelf placed elsewhere is not that shelf
		return this.places.has(rel.split("/")[0]) ? "/" + vaultPath : rel;
	}

	toVault(enginePath: string): string {
		if (enginePath.startsWith("/")) return enginePath.slice(1);
		const top = enginePath.split("/")[0];
		if (top !== "" && this.places.has(top)) return join(this.places.get(top)!, enginePath);
		if (this.root === "") return enginePath;
		return enginePath === "" ? this.root : `${this.root}/${enginePath}`;
	}

	/** A shelf folder renamed (by the sync): the new name stays where the folder is. */
	follow(from: string, to: string): void {
		if (from.includes("/") || to.includes("/") || !this.places.has(from) || this.places.has(to)) return;
		this.places.set(to, this.places.get(from)!);
	}

	/** Why these shelves cannot sync where they are (one inside another), or null. */
	problem(shelves: string[]): string | null {
		const folders = shelves.map((s) => ({ s, f: this.shelfFolder(s).toLowerCase() }));
		for (const a of folders) {
			for (const b of folders) {
				if (a !== b && a.f.startsWith(b.f + "/")) {
					return `the folder of shelf "${a.s}" (${this.shelfFolder(a.s)}) is inside the folder of shelf "${b.s}" — move it out (a shelf cannot hold another)`;
				}
			}
		}
		return null;
	}
}

/** Vault path → engine path. */
export function toEnginePath(layout: string | Layout, vaultPath: string): string {
	return (typeof layout === "string" ? new Layout(layout) : layout).toEngine(vaultPath);
}

/** Engine path → vault path. */
export function toVaultPath(layout: string | Layout, enginePath: string): string {
	return (typeof layout === "string" ? new Layout(layout) : layout).toVault(enginePath);
}

export function isInsideRoot(root: string, vaultPath: string): boolean {
	return root === "" || vaultPath === root || vaultPath.startsWith(root + "/");
}

/**
 * If the vault rename `oldPath` → `newPath` moves the sync folder itself (or one of its
 * ancestors), return the sync folder's new path; otherwise null.
 *
 * Obsidian also emits one rename event per descendant of a moved folder, in no guaranteed
 * order. Those are recognised too: the event is read as "folder P (the sync folder or one of
 * its ancestors) became Q, carrying the same relative tail", for every possible P. So the result
 * is the same whichever event arrives first, and applying it twice is harmless.
 *
 * The paths alone are ambiguous — moving one note "A/B/x.md" → "A/C/x.md" looks exactly like
 * the per-file event of renaming folder "A/B" → "A/C" — so the vault's current state decides:
 * the sync folder only moved if its old path no longer exists and the new one is a folder.
 * (Events fire after the vault has been updated.)
 */
export function rootAfterRename(
	root: string,
	oldPath: string,
	newPath: string,
	isFolder: (vaultPath: string) => boolean,
): string | null {
	if (root === "" || oldPath === newPath || isFolder(root)) return null;
	// Only the sync folder's own event, its ancestors' own events, or events of items INSIDE it
	// can describe its move — never an unrelated item that merely shares an ancestor.
	const insideRoot = oldPath === root || oldPath.startsWith(root + "/");
	const segs = root.split("/");
	// P = the sync folder itself, then each ancestor
	for (let n = segs.length; n >= 1; n--) {
		const p = segs.slice(0, n).join("/");
		if (oldPath !== p && !(insideRoot && oldPath.startsWith(p + "/"))) continue;
		const rest = oldPath.slice(p.length); // "" or "/…"
		if (rest !== "" && !newPath.endsWith(rest)) continue;
		const q = newPath.slice(0, newPath.length - rest.length);
		if (q === "" || q.endsWith("/")) continue;
		const candidate = q + root.slice(p.length);
		if (isFolder(candidate)) return candidate;
	}
	return null;
}

/** Thrown when the sync folder (or a shelf's location) disappears during a run: the run must stop, not recreate it. */
export class SyncFolderMissingError extends Error {
	readonly fatal = true;
	constructor(root: string, shelf?: string) {
		super(
			shelf === undefined
				? `the sync folder "${root}" was moved or removed during the sync — sync stopped, run it again`
				: `the folder "${root}" (where shelf "${shelf}" is) was moved or removed during the sync — sync stopped, run it again`,
		);
		this.name = "SyncFolderMissingError";
	}
}

/** VaultAdapter view of the shelves (in the sync folder, or placed elsewhere) over a whole-vault adapter. */
export class RootedVault implements VaultAdapter {
	readonly layout: Layout;

	constructor(
		private readonly inner: VaultAdapter,
		layout: string | Layout,
	) {
		// a copy: shelf renames made by this run follow their folder here; the settings follow by onTargetRenamed
		this.layout = typeof layout === "string" ? new Layout(layout) : new Layout(layout.root, layout.places);
	}

	get root(): string {
		return this.layout.root;
	}

	private v(p: string): string {
		return this.layout.toVault(p);
	}
	private e(p: string): string {
		return this.layout.toEngine(p);
	}

	/** The shelf folder `from` is being renamed `to` by the sync: `to` is where `from` is. */
	followShelf(from: string, to: string): void {
		this.layout.follow(from, to);
	}

	async list(top: string): Promise<VaultEntry[]> {
		return (await this.inner.list(this.v(top))).map((x) => ({ ...x, path: this.e(x.path) }));
	}
	async stat(path: string): Promise<VaultEntry | null> {
		const s = await this.inner.stat(this.v(path));
		return s ? { ...s, path } : null;
	}
	/** Before any change inside a shelf: the folder it is in must still be where we think it is. */
	private async guard(...paths: string[]): Promise<void> {
		for (const p of paths) {
			if (p.startsWith("/")) continue;
			const top = p.split("/")[0];
			const placed = top !== "" && this.layout.places.has(top);
			const base = this.layout.parentOf(top);
			if (base === "") continue;
			const st = await this.inner.stat(base);
			if (!st || st.kind !== "folder") throw new SyncFolderMissingError(base, placed ? top : undefined);
		}
	}

	read(path: string): Promise<string> {
		return this.inner.read(this.v(path));
	}
	async write(path: string, content: string): Promise<void> {
		await this.guard(path);
		return this.inner.write(this.v(path), content);
	}
	async replace(path: string, expected: string, content: string): Promise<boolean> {
		await this.guard(path);
		return this.inner.replace(this.v(path), expected, content);
	}
	async create(path: string, content: string): Promise<void> {
		await this.guard(path);
		return this.inner.create(this.v(path), content);
	}
	async mkdir(path: string): Promise<void> {
		await this.guard(path);
		return this.inner.mkdir(this.v(path));
	}
	async rename(from: string, to: string): Promise<void> {
		this.layout.follow(from, to); // a shelf folder renamed stays where it is
		await this.guard(from, to);
		return this.inner.rename(this.v(from), this.v(to));
	}
	async trash(path: string): Promise<void> {
		await this.guard(path);
		return this.inner.trash(this.v(path));
	}
	readBinary(path: string): Promise<Uint8Array> {
		return this.inner.readBinary(this.v(path));
	}
	async createBinary(path: string, data: Uint8Array): Promise<void> {
		await this.guard(path);
		return this.inner.createBinary(this.v(path), data);
	}
	async attachmentPath(filename: string, notePath: string): Promise<string> {
		return this.e(await this.inner.attachmentPath(filename, this.v(notePath)));
	}
	async fullLinkPath(path: string): Promise<string> {
		return this.inner.fullLinkPath(this.v(path));
	}
	async resolveLink(linkpath: string, fromPath: string): Promise<string | null> {
		const r = await this.inner.resolveLink(linkpath, this.v(fromPath));
		return r === null ? null : this.e(r);
	}
	noteLink(path: string, fromPath: string, subpath: string, alias: string): Promise<string> {
		return this.inner.noteLink(this.v(path), this.v(fromPath), subpath, alias);
	}
}
