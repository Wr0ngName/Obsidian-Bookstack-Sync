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
	/** The shelf folder `from` is about to be renamed `to`: `to` is looked for where `from` is (shelves placed outside the sync folder). */
	followShelf?(from: string, to: string): void;
	read(path: string): Promise<string>;
	/** Overwrite an existing file. */
	write(path: string, content: string): Promise<void>;
	/**
	 * Overwrite only if the file still holds exactly `expected` (atomic in Obsidian): never replaces
	 * an edit saved meanwhile. False if it changed (nothing written).
	 */
	replace(path: string, expected: string, content: string): Promise<boolean>;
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
/**
 * The folder Obsidian's "Default location for new attachments" means for a note:
 * "/" (or "") vault root, "./" same folder as the note, "./sub" subfolder of the note's folder,
 * anything else that folder of the vault.
 */
export function attachmentFolderFor(setting: string, notePath: string): string {
	const noteDir = notePath.includes("/") ? notePath.slice(0, notePath.lastIndexOf("/")) : "";
	const s = setting.trim().replace(/\/+$/, "");
	if (s === "" || s === "/") return "";
	if (s === ".") return noteDir;
	if (s.startsWith("./")) return [noteDir, s.slice(2)].filter(Boolean).join("/");
	return s.replace(/^\/+/, "");
}

/**
 * Obsidian writes markdown links with only spaces encoded: a "%" in a name stays as it is
 * ("50% Done" → "50%%20Done"), which Obsidian itself then cannot follow (verified in Obsidian
 * 1.15). A literal "%" — one not starting Obsidian's own "%20" — becomes "%25". Wikilinks unchanged.
 */
export function fixMarkdownLinkPercent(link: string): string {
	if (link.startsWith("[[") || link.startsWith("![[") || !link.endsWith(")")) return link;
	const i = link.lastIndexOf("](");
	if (i < 0) return link;
	return link.slice(0, i + 2) + link.slice(i + 2, -1).replace(/%(?!20)/g, "%25") + ")";
}

/** The vault's files, indexed once for many link resolutions (rebuilding it per link is O(files)). */
export interface FileIndex {
	files: string[];
	set: Set<string>;
	lower: Map<string, string>;
}

export function fileIndex(files: string[]): FileIndex {
	return { files, set: new Set(files), lower: new Map(files.map((f) => [f.toLowerCase(), f])) };
}

export function resolveLinkAmong(linkpath: string, fromPath: string, filesOrIndex: string[] | FileIndex): string | null {
	const idx = Array.isArray(filesOrIndex) ? fileIndex(filesOrIndex) : filesOrIndex;
	const { files, set, lower } = idx;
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
