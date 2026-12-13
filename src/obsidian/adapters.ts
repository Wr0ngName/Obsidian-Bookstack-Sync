import { App, normalizePath, requestUrl, TAbstractFile, TFile, TFolder } from "obsidian";
import { lowerCaseHeaders, Transport } from "../core/http";
import { attachmentFolderFor, FileIndex, fileIndex, fixMarkdownLinkPercent, resolveLinkAmong, VaultAdapter, VaultEntry } from "../core/vault";

/** HTTP through Obsidian's requestUrl: no CORS restrictions, works on desktop and mobile. */
export const obsidianTransport: Transport = async (req) => {
	// requestUrl has no timeout: without one, a server that accepts the connection and never answers
	// (or a phone switching networks) would keep the sync busy until Obsidian restarts
	let timer: number | undefined;
	const timeout = new Promise<never>((_, reject) => {
		if (req.timeoutMs) timer = window.setTimeout(() => reject(new Error(`no answer within ${Math.round(req.timeoutMs! / 1000)} s`)), req.timeoutMs);
	});
	let res;
	try {
		res = await Promise.race([
			requestUrl({
				url: req.url,
				method: req.method,
				headers: req.headers,
				body:
					req.body instanceof Uint8Array
						? (req.body.buffer.slice(req.body.byteOffset, req.body.byteOffset + req.body.byteLength) as ArrayBuffer)
						: req.body,
				throw: false,
			}),
			timeout,
		]);
	} finally {
		if (timer !== undefined) window.clearTimeout(timer);
	}
	let bytes: Uint8Array | undefined;
	try {
		bytes = new Uint8Array(res.arrayBuffer);
	} catch {
		bytes = undefined;
	}
	let text = "";
	try {
		text = bytes && bytes.length > 0 ? new TextDecoder().decode(bytes) : res.text;
	} catch {
		text = "";
	}
	return { status: res.status, headers: lowerCaseHeaders(res.headers), text, bytes };
};

interface ExpectedOp {
	kind: "rename" | "change";
	from: string;
	to?: string;
	/** Matches events for descendants too (folder rename / trash). */
	subtree: boolean;
	expires: number;
}

/**
 * Vault operations performed by the sync engine fire the same events as user
 * actions. They are announced here first so the plugin can tell them apart:
 * - a single create/modify is matched by exactly one event (count based), so a
 *   user edit right after a pull is never swallowed;
 * - folder renames and trashes also emit one event per descendant, matched by
 *   prefix until they expire.
 */
export class SelfOps {
	private ops: ExpectedOp[] = [];

	constructor(
		private readonly now: () => number = () => Date.now(),
		private readonly ttlMs = 15000,
	) {}

	private prune(): void {
		const t = this.now();
		this.ops = this.ops.filter((o) => o.expires >= t);
	}

	expectRename(from: string, to: string): void {
		this.ops.push({ kind: "rename", from, to, subtree: true, expires: this.now() + this.ttlMs });
	}

	expectChange(path: string, subtree = false): void {
		this.ops.push({ kind: "change", from: path, subtree, expires: this.now() + this.ttlMs });
	}

	forgetRename(from: string, to: string): void {
		this.ops = this.ops.filter((o) => !(o.kind === "rename" && o.from === from && o.to === to));
	}

	isOwnRename(from: string, to: string): boolean {
		this.prune();
		return this.ops.some(
			(o) =>
				o.kind === "rename" &&
				(from === o.from ? to === o.to : from.startsWith(o.from + "/") && to === o.to + from.slice(o.from.length)),
		);
	}

	isOwnChange(path: string): boolean {
		this.prune();
		const i = this.ops.findIndex((o) => o.kind === "change" && o.from === path && !o.subtree);
		if (i >= 0) {
			this.ops.splice(i, 1);
			return true;
		}
		return this.ops.some((o) => o.kind === "change" && o.subtree && (path === o.from || path.startsWith(o.from + "/")));
	}
}

export class ObsidianVault implements VaultAdapter {
	constructor(
		private readonly app: App,
		private readonly selfOps: SelfOps,
	) {}

	private index: FileIndex | null = null;

	private get(path: string): TAbstractFile | null {
		return this.app.vault.getAbstractFileByPath(normalizePath(path));
	}

	private file(path: string): TFile {
		const f = this.get(path);
		if (!(f instanceof TFile)) throw new Error(`Not a file: ${path}`);
		return f;
	}

	private toEntry(f: TAbstractFile): VaultEntry {
		return f instanceof TFile
			? { path: f.path, kind: "file", mtime: f.stat.mtime }
			: { path: f.path, kind: "folder", mtime: 0 };
	}

	async list(root: string): Promise<VaultEntry[]> {
		const top = this.get(root);
		if (!top) return [];
		const out: VaultEntry[] = [];
		const walk = (f: TAbstractFile) => {
			out.push(this.toEntry(f));
			if (f instanceof TFolder) for (const c of f.children) walk(c);
		};
		walk(top);
		return out;
	}

	async stat(path: string): Promise<VaultEntry | null> {
		const f = this.get(path);
		return f ? this.toEntry(f) : null;
	}

	read(path: string): Promise<string> {
		return this.app.vault.read(this.file(path));
	}

	async write(path: string, content: string): Promise<void> {
		this.selfOps.expectChange(normalizePath(path));
		await this.app.vault.modify(this.file(path), content);
	}

	async replace(path: string, expected: string, content: string): Promise<boolean> {
		let same = false;
		this.selfOps.expectChange(normalizePath(path));
		// Obsidian's process() hands over the file's current content and writes our result atomically
		await this.app.vault.process(this.file(path), (data) => {
			same = data === expected;
			return same ? content : data;
		});
		return same;
	}

	async create(path: string, content: string): Promise<void> {
		this.index = null; // the vault's file list changes
		this.selfOps.expectChange(normalizePath(path));
		await this.app.vault.create(normalizePath(path), content);
	}

	async mkdir(path: string): Promise<void> {
		this.index = null; // the vault's file list changes
		const existing = this.get(path);
		if (existing instanceof TFolder) return;
		if (existing) throw new Error(`A file already exists at ${path}`);
		this.selfOps.expectChange(normalizePath(path));
		await this.app.vault.createFolder(normalizePath(path));
	}

	async rename(fromPath: string, toPath: string): Promise<void> {
		this.index = null; // the vault's file list changes
		const f = this.get(fromPath);
		if (!f) throw new Error(`Not found: ${fromPath}`);
		const from = f.path;
		const to = normalizePath(toPath);
		this.selfOps.expectRename(from, to);
		try {
			// fileManager keeps [[links]] in other notes up to date
			await this.app.fileManager.renameFile(f, to);
		} catch (e) {
			this.selfOps.forgetRename(from, to);
			throw e;
		}
	}

	async readBinary(path: string): Promise<Uint8Array> {
		return new Uint8Array(await this.app.vault.readBinary(this.file(path)));
	}

	private async ensureFolder(dir: string): Promise<void> {
		if (dir === "" || dir === "/") return;
		const existing = this.get(dir);
		if (existing instanceof TFolder) return;
		const i = dir.lastIndexOf("/");
		if (i > 0) await this.ensureFolder(dir.slice(0, i));
		this.selfOps.expectChange(normalizePath(dir));
		await this.app.vault.createFolder(normalizePath(dir));
	}

	async createBinary(path: string, data: Uint8Array): Promise<void> {
		this.index = null; // the vault's file list changes
		const p = normalizePath(path);
		const i = p.lastIndexOf("/");
		if (i > 0) await this.ensureFolder(p.slice(0, i));
		this.selfOps.expectChange(p);
		await this.app.vault.createBinary(p, data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer);
	}

	async attachmentPath(filename: string, notePath: string): Promise<string> {
		const note = normalizePath(notePath);
		// "Default location for new attachments" + de-duplicated file name, like a paste in Obsidian
		if (this.app.vault.getAbstractFileByPath(note) instanceof TFile) {
			return normalizePath(await this.app.fileManager.getAvailablePathForAttachment(filename, note));
		}
		// First download of a page: its note is created after its files, and for a note that does
		// not exist Obsidian puts "next to the note" attachments at the vault root. Apply the
		// setting from the folder the note is being created in.
		const vault = this.app.vault as unknown as { getConfig?(key: string): unknown };
		const setting = vault.getConfig?.("attachmentFolderPath");
		if (typeof setting !== "string") return normalizePath(await this.app.fileManager.getAvailablePathForAttachment(filename, note));
		const folder = attachmentFolderFor(setting, note);
		const dot = filename.lastIndexOf(".");
		const stem = dot > 0 ? filename.slice(0, dot) : filename;
		const ext = dot > 0 ? filename.slice(dot) : "";
		for (let i = 0; ; i++) {
			const p = normalizePath(`${folder ? folder + "/" : ""}${i === 0 ? stem : `${stem} ${i}`}${ext}`);
			if (!this.app.vault.getAbstractFileByPath(p)) return p;
		}
	}

	async fullLinkPath(path: string): Promise<string> {
		return normalizePath(path);
	}

	async resolveLink(linkpath: string, fromPath: string): Promise<string | null> {
		if (!linkpath.startsWith("./") && !linkpath.startsWith("../")) {
			// Obsidian's own resolution (shortest path / same folder rules, attachment settings)
			const f = this.app.metadataCache.getFirstLinkpathDest(linkpath, fromPath);
			if (f) return f.path;
		}
		// indexed once per sync (this adapter's life), not once per link: rebuilt after its own changes
		this.index ??= fileIndex(this.app.vault.getFiles().map((f) => f.path));
		return resolveLinkAmong(linkpath, fromPath, this.index);
	}

	async noteLink(path: string, fromPath: string, subpath: string, alias: string): Promise<string> {
		const f = this.app.vault.getAbstractFileByPath(normalizePath(path));
		// Obsidian writes it: wikilinks or markdown links, and the "New link format", as the user set them
		if (f instanceof TFile) return fixMarkdownLinkPercent(this.app.fileManager.generateMarkdownLink(f, fromPath, subpath, alias));
		const target = normalizePath(path).replace(/\.md$/i, "");
		return `[[${target}${subpath}${alias ? `|${alias}` : ""}]]`;
	}

	async trash(path: string): Promise<void> {
		this.index = null; // the vault's file list changes
		const f = this.get(path);
		if (!f) return;
		this.selfOps.expectChange(f.path, true);
		// follows the user's "Deleted files" setting (system trash, vault .trash or permanent)
		await this.app.fileManager.trashFile(f);
	}
}
