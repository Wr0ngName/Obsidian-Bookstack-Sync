/** File-system abstraction used by the sync engine (Obsidian vault or Node fs in tests). */
export interface VaultEntry {
	/** Vault-relative, '/'-separated path. */
	path: string;
	kind: "file" | "folder";
	/** Modification time in ms (0 for folders if unknown). */
	mtime: number;
}

export interface VaultAdapter {
	/** All entries under folder `top` (recursively), including `top` itself. Empty if it does not exist. */
	list(top: string): Promise<VaultEntry[]>;
	stat(path: string): Promise<VaultEntry | null>;
	read(path: string): Promise<string>;
	/** Overwrite an existing file. */
	write(path: string, content: string): Promise<void>;
	/** Create a new file; fails if it exists. Parent folder exists. */
	create(path: string, content: string): Promise<void>;
	/** Create a folder (no-op if it exists). Parent folder exists. */
	mkdir(path: string): Promise<void>;
	/** Rename/move a file or folder. Target parent exists, target does not. */
	rename(from: string, to: string): Promise<void>;
	/** Move to the (recoverable) trash. */
	trash(path: string): Promise<void>;
	readBinary(path: string): Promise<Uint8Array>;
	/** Create a new binary file (parent folders are created if needed). */
	createBinary(path: string, data: Uint8Array): Promise<void>;
	/** Free path for a new attachment of note `notePath`, honouring the vault's attachment settings. */
	attachmentPath(filename: string, notePath: string): Promise<string>;
	/** Unambiguous link text for `path`: its full vault path (used for files downloaded from BookStack). */
	fullLinkPath(path: string): Promise<string>;
	/** Resolve a link target written in note `fromPath` the way Obsidian does; null if unresolved. */
	resolveLink(linkpath: string, fromPath: string): Promise<string | null>;
	/**
	 * A link to note `path`, written in note `fromPath` the way the user writes links
	 * (wikilinks or markdown links, link format). `subpath`: "#Heading" or ""; `alias`: "" = default.
	 */
	noteLink(path: string, fromPath: string, subpath: string, alias: string): Promise<string>;
}

/** Shared resolution rules: relative paths, exact vault path, then unique-ish suffix match. */
export function resolveLinkAmong(linkpath: string, fromPath: string, files: string[]): string | null {
	const dir = fromPath.includes("/") ? fromPath.slice(0, fromPath.lastIndexOf("/")) : "";
	const norm = (p: string): string => {
		const out: string[] = [];
		for (const seg of p.split("/")) {
			if (seg === "" || seg === ".") continue;
			if (seg === "..") out.pop();
			else out.push(seg);
		}
		return out.join("/");
	};
	const set = new Set(files);
	const lower = new Map(files.map((f) => [f.toLowerCase(), f]));
	const tryPath = (p: string): string | null => (set.has(p) ? p : (lower.get(p.toLowerCase()) ?? null));
	if (linkpath.startsWith("./") || linkpath.startsWith("../")) return tryPath(norm(`${dir}/${linkpath}`));
	// a bare file name prefers the note's own folder; a path prefers the vault-absolute match
	const bare = !norm(linkpath).includes("/");
	const rel = tryPath(norm(`${dir}/${linkpath}`));
	if (bare && rel) return rel;
	const exact = tryPath(norm(linkpath));
	if (exact) return exact;
	if (rel) return rel;
	const suffix = "/" + norm(linkpath).toLowerCase();
	const matches = files.filter((f) => ("/" + f.toLowerCase()).endsWith(suffix));
	if (matches.length === 0) return null;
	const sameDir = matches.find((f) => f.startsWith(dir + "/") && !f.slice(dir.length + 1).includes("/"));
	if (sameDir) return sameDir;
	return matches.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
}
