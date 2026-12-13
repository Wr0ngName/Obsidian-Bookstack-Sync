/**
 * Sync folder support: the engine always works with paths relative to the sync folder
 * ("Shelf/Book/Note.md"), so its logic and the persisted state are independent of where
 * that folder sits in the vault. Files outside the sync folder (e.g. images in a vault-wide
 * attachment folder) are represented as "/" + their vault path.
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

/** Vault path → engine path. */
export function toEnginePath(root: string, vaultPath: string): string {
	if (root === "") return vaultPath;
	if (vaultPath === root) return "";
	if (vaultPath.startsWith(root + "/")) return vaultPath.slice(root.length + 1);
	return "/" + vaultPath;
}

/** Engine path → vault path. */
export function toVaultPath(root: string, enginePath: string): string {
	if (enginePath.startsWith("/")) return enginePath.slice(1);
	if (root === "") return enginePath;
	return enginePath === "" ? root : `${root}/${enginePath}`;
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

/** Thrown when the sync folder disappears during a run: the run must stop, not recreate it. */
export class SyncFolderMissingError extends Error {
	readonly fatal = true;
	constructor(root: string) {
		super(`the sync folder "${root}" was moved or removed during the sync — sync stopped, run it again`);
		this.name = "SyncFolderMissingError";
	}
}

/** VaultAdapter view of the sync folder over a whole-vault adapter. */
export class RootedVault implements VaultAdapter {
	constructor(
		private readonly inner: VaultAdapter,
		readonly root: string,
	) {}

	private v(p: string): string {
		return toVaultPath(this.root, p);
	}
	private e(p: string): string {
		return toEnginePath(this.root, p);
	}

	async list(top: string): Promise<VaultEntry[]> {
		return (await this.inner.list(this.v(top))).map((x) => ({ ...x, path: this.e(x.path) }));
	}
	async stat(path: string): Promise<VaultEntry | null> {
		const s = await this.inner.stat(this.v(path));
		return s ? { ...s, path } : null;
	}
	/** Before any change inside the sync folder: it must still be where we think it is. */
	private async guard(...paths: string[]): Promise<void> {
		if (this.root === "" || paths.every((p) => p.startsWith("/"))) return;
		const st = await this.inner.stat(this.root);
		if (!st || st.kind !== "folder") throw new SyncFolderMissingError(this.root);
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
