/**
 * In-memory stand-in for the parts of the Obsidian API used by the plugin.
 * Aliased as "obsidian" by vitest. Behaviour mirrors Obsidian where it matters:
 * - vault events fire synchronously after each operation
 * - renaming a folder fires 'rename' for the folder AND every descendant
 * - create/createFolder fail when the target exists or the parent is missing
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

(globalThis as any).window ??= globalThis;

export const notices: string[] = [];
export const openedModals: any[] = [];

/** desktop unless a test switches it (mobile has no status bar) */
export const Platform = { isMobile: false, isDesktop: true };

export function normalizePath(p: string): string {
	const n = p.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^\/+|\/+$/g, "");
	return n === "" ? "/" : n;
}

export async function requestUrl(req: { url: string; method?: string; headers?: Record<string, string>; body?: string }) {
	const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
	const headers: Record<string, string> = {};
	res.headers.forEach((v, k) => (headers[k] = v));
	// like Obsidian's requestUrl: the same body exposed as text and as ArrayBuffer
	const arrayBuffer = await res.arrayBuffer();
	const text = new TextDecoder().decode(arrayBuffer);
	return { status: res.status, headers, text, json: undefined, arrayBuffer };
}

export class Notice {
	constructor(message: string) {
		notices.push(message);
	}
	hide() {}
}

// ------------------------------------------------------------------ DOM stub
export function el(): any {
	const node: any = {
		style: {},
		children: [] as any[],
		text: "",
		createEl: (_tag: string, o?: { text?: string }) => {
			const c = el();
			c.text = o?.text ?? "";
			node.children.push(c);
			return c;
		},
		createDiv: (o?: { text?: string }) => node.createEl("div", o),
		createSpan: (o?: { text?: string }) => node.createEl("span", o),
		empty: () => (node.children = []),
		setText: (t: string) => (node.text = t),
		addClass: () => undefined,
		setAttribute: () => undefined,
		addEventListener: () => undefined,
	};
	return node;
}

// ------------------------------------------------------------------- files
export abstract class TAbstractFile {
	vault!: Vault;
	path = "";
	name = "";
	get parent(): TFolder | null {
		if (this.path === "/") return null;
		const i = this.path.lastIndexOf("/");
		return this.vault.getAbstractFileByPath(i === -1 ? "/" : this.path.slice(0, i)) as TFolder | null;
	}
}
export class TFile extends TAbstractFile {
	stat = { ctime: 0, mtime: 0, size: 0 };
	content = "";
	bytes?: Uint8Array;
	get basename() {
		return this.name.replace(/\.[^.]+$/, "");
	}
	get extension() {
		const m = /\.([^.]+)$/.exec(this.name);
		return m ? m[1] : "";
	}
}
export class TFolder extends TAbstractFile {
	get children(): TAbstractFile[] {
		return this.vault.childrenOf(this.path);
	}
	isRoot() {
		return this.path === "/";
	}
}

type Handler = (...args: any[]) => void;

let clock = Date.now();
const tick = () => (clock = Math.max(clock + 1, Date.now()));

export class Vault {
	reverseRenameEvents = false;
	private items = new Map<string, TAbstractFile>();
	private handlers = new Map<string, Set<Handler>>();
	adapter: DataAdapter;

	constructor() {
		const root = new TFolder();
		root.vault = this;
		root.path = "/";
		root.name = "";
		this.items.set("/", root);
		this.adapter = new DataAdapter();
	}

	on(name: string, cb: Handler) {
		if (!this.handlers.has(name)) this.handlers.set(name, new Set());
		this.handlers.get(name)!.add(cb);
		return { name, cb, source: this };
	}
	offref(ref: { name: string; cb: Handler }) {
		this.handlers.get(ref.name)?.delete(ref.cb);
	}
	trigger(name: string, ...args: any[]) {
		for (const cb of this.handlers.get(name) ?? []) cb(...args);
	}

	childrenOf(path: string): TAbstractFile[] {
		const prefix = path === "/" ? "" : path + "/";
		return Array.from(this.items.values()).filter(
			(f) => f.path !== "/" && f.path.startsWith(prefix) && !f.path.slice(prefix.length).includes("/"),
		);
	}
	getRoot(): TFolder {
		return this.items.get("/") as TFolder;
	}
	getAbstractFileByPath(p: string): TAbstractFile | null {
		return this.items.get(normalizePath(p)) ?? null;
	}
	getAllLoadedFiles(): TAbstractFile[] {
		return Array.from(this.items.values());
	}

	private parentOk(path: string) {
		const i = path.lastIndexOf("/");
		const parent = i === -1 ? "/" : path.slice(0, i);
		if (!(this.items.get(parent) instanceof TFolder)) throw new Error(`Parent folder missing for ${path}`);
	}
	private exists(path: string) {
		const lower = path.toLowerCase();
		for (const k of this.items.keys()) if (k.toLowerCase() === lower) return true;
		return false;
	}

	async create(path: string, content: string): Promise<TFile> {
		path = normalizePath(path);
		if (this.exists(path)) throw new Error("File already exists.");
		this.parentOk(path);
		const f = new TFile();
		f.vault = this;
		f.path = path;
		f.name = path.split("/").pop()!;
		f.content = content;
		f.stat = { ctime: tick(), mtime: clock, size: content.length };
		this.items.set(path, f);
		this.trigger("create", f);
		return f;
	}
	async createFolder(path: string): Promise<TFolder> {
		path = normalizePath(path);
		if (this.exists(path)) throw new Error("Folder already exists.");
		this.parentOk(path);
		const f = new TFolder();
		f.vault = this;
		f.path = path;
		f.name = path.split("/").pop()!;
		this.items.set(path, f);
		this.trigger("create", f);
		return f;
	}
	async read(f: TFile): Promise<string> {
		if (this.items.get(f.path) !== f) throw new Error(`File gone: ${f.path}`);
		return f.content;
	}
	async createBinary(path: string, data: ArrayBuffer): Promise<TFile> {
		const f = await this.create(path, "");
		f.bytes = new Uint8Array(data);
		f.stat = { ...f.stat, size: f.bytes.length };
		return f;
	}
	async readBinary(f: TFile): Promise<ArrayBuffer> {
		if (f.bytes) return f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength) as ArrayBuffer;
		const bytes = new TextEncoder().encode(f.content);
		return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
	}
	getFiles(): TFile[] {
		return Array.from(this.items.values()).filter((f): f is TFile => f instanceof TFile);
	}
	cachedRead(f: TFile) {
		return this.read(f);
	}
	getMarkdownFiles(): TFile[] {
		return this.getFiles().filter((f) => f.extension === "md");
	}
	/** atomic read-modify-write, like Obsidian's Vault.process */
	async process(f: TFile, fn: (data: string) => string): Promise<string> {
		const next = fn(f.content);
		if (next !== f.content) await this.modify(f, next);
		return next;
	}
	async modify(f: TFile, content: string): Promise<void> {
		if (this.items.get(f.path) !== f) throw new Error(`File gone: ${f.path}`);
		f.content = content;
		f.stat = { ...f.stat, mtime: tick(), size: content.length };
		this.trigger("modify", f);
	}
	async rename(f: TAbstractFile, newPath: string): Promise<void> {
		newPath = normalizePath(newPath);
		const old = f.path;
		if (old.toLowerCase() !== newPath.toLowerCase() && this.exists(newPath)) throw new Error("Destination file already exists!");
		this.parentOk(newPath);
		const moved = Array.from(this.items.values()).filter((x) => x.path === old || x.path.startsWith(old + "/"));
		for (const x of moved) this.items.delete(x.path);
		const events: [TAbstractFile, string][] = [];
		for (const x of moved) {
			const prev = x.path;
			x.path = newPath + x.path.slice(old.length);
			x.name = x.path.split("/").pop()!;
			this.items.set(x.path, x);
			events.push([x, prev]);
		}
		// Obsidian does not guarantee the order of the per-file events: tests can reverse it
		if (this.reverseRenameEvents) events.reverse();
		for (const [x, prev] of events) this.trigger("rename", x, prev);
	}
	async trash(f: TAbstractFile, _system: boolean): Promise<void> {
		const gone = Array.from(this.items.values()).filter((x) => x.path === f.path || x.path.startsWith(f.path + "/"));
		for (const x of gone) this.items.delete(x.path);
		for (const x of gone.reverse()) this.trigger("delete", x);
	}
	async delete(f: TAbstractFile) {
		return this.trash(f, false);
	}

	// ---- test helpers: act like the user
	async userWrite(path: string, content: string) {
		const existing = this.getAbstractFileByPath(path);
		if (existing instanceof TFile) return this.modify(existing, content);
		const parts = normalizePath(path).split("/");
		for (let i = 1; i < parts.length; i++) {
			const dir = parts.slice(0, i).join("/");
			if (!this.getAbstractFileByPath(dir)) await this.createFolder(dir);
		}
		return this.create(path, content);
	}
	text(path: string): string | undefined {
		const f = this.getAbstractFileByPath(path);
		return f instanceof TFile ? f.content : undefined;
	}
	paths(): string[] {
		return Array.from(this.items.keys())
			.filter((p) => p !== "/")
			.sort();
	}
}

export class DataAdapter {
	files = new Map<string, string>();
	async exists(p: string) {
		return this.files.has(normalizePath(p));
	}
	async read(p: string) {
		const v = this.files.get(normalizePath(p));
		if (v === undefined) throw new Error(`ENOENT ${p}`);
		return v;
	}
	async write(p: string, d: string) {
		this.files.set(normalizePath(p), d);
	}
	async remove(p: string) {
		this.files.delete(normalizePath(p));
	}
	async rename(a: string, b: string) {
		if (this.files.has(normalizePath(b))) throw new Error("Destination exists");
		const v = await this.read(a);
		this.files.delete(normalizePath(a));
		this.files.set(normalizePath(b), v);
	}
}

export class FileManager {
	constructor(private vault: Vault) {}
	attachmentFolder = "_attachments";
	async getAvailablePathForAttachment(filename: string, _source?: string): Promise<string> {
		if (!this.vault.getAbstractFileByPath(this.attachmentFolder)) await this.vault.createFolder(this.attachmentFolder);
		const dot = filename.lastIndexOf(".");
		const stem = dot > 0 ? filename.slice(0, dot) : filename;
		const ext = dot > 0 ? filename.slice(dot) : "";
		for (let i = 0; ; i++) {
			const p = `${this.attachmentFolder}/${i === 0 ? stem : `${stem} ${i}`}${ext}`;
			if (!this.vault.getAbstractFileByPath(p)) return p;
		}
	}
	renameFile(f: TAbstractFile, newPath: string) {
		return this.vault.rename(f, newPath);
	}
	/** default settings: wikilinks, shortest path; `useMarkdownLinks` switches like the user setting */
	useMarkdownLinks = false;
	metadataCache: MetadataCache | null = null;
	generateMarkdownLink(file: TFile, source: string, subpath = "", alias = ""): string {
		const text = this.metadataCache ? this.metadataCache.fileToLinktext(file, source, true) : file.path.replace(/\.md$/, "");
		if (this.useMarkdownLinks) return `[${alias || file.basename}](${encodeURI(file.path)}${subpath ? `#${encodeURI(subpath.slice(1))}` : ""})`;
		return `[[${text}${subpath}${alias ? `|${alias}` : ""}]]`;
	}
	/** Obsidian: follows the user's "Deleted files" setting; here it just records and deletes. */
	trashed: string[] = [];
	async trashFile(f: TAbstractFile): Promise<boolean> {
		this.trashed.push(f.path);
		await this.vault.trash(f, true);
		return true;
	}
}

export class MenuItem {
	title = "";
	icon = "";
	handler: (() => void) | null = null;
	setTitle(t: string) {
		this.title = t;
		return this;
	}
	setIcon(i: string) {
		this.icon = i;
		return this;
	}
	onClick(cb: () => void) {
		this.handler = cb;
		return this;
	}
}

export class Menu {
	items: MenuItem[] = [];
	addItem(cb: (item: MenuItem) => unknown) {
		const item = new MenuItem();
		cb(item);
		this.items.push(item);
		return this;
	}
}

export class Workspace {
	private ready: (() => void)[] = [];
	private handlers = new Map<string, Set<Handler>>();
	activeFile: TFile | null = null;
	on(name: string, cb: Handler) {
		if (!this.handlers.has(name)) this.handlers.set(name, new Set());
		this.handlers.get(name)!.add(cb);
		return { name, cb, source: this };
	}
	offref(ref: { name: string; cb: Handler }) {
		this.handlers.get(ref.name)?.delete(ref.cb);
	}
	trigger(name: string, ...args: any[]) {
		for (const cb of this.handlers.get(name) ?? []) cb(...args);
	}
	layoutReady = false;
	onLayoutReady(cb: () => void) {
		if (this.layoutReady) cb();
		else this.ready.push(cb);
	}
	fireLayoutReady() {
		this.layoutReady = true;
		for (const cb of this.ready.splice(0)) cb();
	}
	getActiveFile() {
		return this.activeFile;
	}
}

export class MetadataCache {
	constructor(private vault: Vault) {}
	fileToLinktext(file: TFile, _source: string, omitMd = true): string {
		const same = this.vault.getFiles().filter((f) => f.name.toLowerCase() === file.name.toLowerCase());
		const text = same.length <= 1 ? file.name : file.path;
		return omitMd ? text.replace(/\.md$/, "") : text;
	}
	getFirstLinkpathDest(linkpath: string, _source: string): TFile | null {
		const lower = linkpath.toLowerCase();
		const m = this.vault.getFiles().filter((f) => f.path.toLowerCase() === lower || f.path.toLowerCase().endsWith("/" + lower));
		return m.sort((a, b) => a.path.length - b.path.length)[0] ?? null;
	}
}

/** Obsidian's secret storage: per device and outside the vault (here: per App instance). */
export class SecretStorage {
	readonly secrets = new Map<string, string>();
	setSecret(id: string, secret: string): void {
		if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)) throw new Error(`invalid secret id ${id}`);
		this.secrets.set(id, secret);
	}
	getSecret(id: string): string | null {
		return this.secrets.get(id) ?? null;
	}
	listSecrets(): string[] {
		return Array.from(this.secrets.keys());
	}
}

export class App {
	vault = new Vault();
	metadataCache = new MetadataCache(this.vault);
	workspace = new Workspace();
	fileManager = new FileManager(this.vault);
	secretStorage = new SecretStorage();
	/** Obsidian's per-device, per-vault local storage (a new App = another device). */
	private localStore = new Map<string, unknown>();
	constructor() {
		this.fileManager.metadataCache = this.metadataCache;
	}
	loadLocalStorage(key: string): unknown {
		return this.localStore.has(key) ? this.localStore.get(key) : null;
	}
	saveLocalStorage(key: string, data: unknown): void {
		if (data === null) this.localStore.delete(key);
		else this.localStore.set(key, data);
	}
}

// --------------------------------------------------------------- components
export class Component {
	private cleanups: (() => void)[] = [];
	register(cb: () => void) {
		this.cleanups.push(cb);
	}
	registerEvent(ref: { name: string; cb: Handler; source?: { offref(r: unknown): void } }) {
		this.cleanups.push(() => ref.source?.offref(ref));
	}
	registerDomEvent(_el: any, _type: string, _cb: any) {}
	registerInterval(id: number) {
		this.cleanups.push(() => clearInterval(id));
		return id;
	}
	unloadComponent() {
		for (const c of this.cleanups.splice(0)) c();
	}
}

export class Plugin extends Component {
	settings?: unknown;
	commands: { id: string; name: string; callback?: () => void; checkCallback?: (checking: boolean) => boolean }[] = [];
	statusBar: any[] = [];
	data: unknown = null;
	constructor(
		public app: App,
		public manifest: { id: string; dir: string; version: string },
	) {
		super();
	}
	addCommand(c: { id: string; name: string; callback?: () => void; checkCallback?: (checking: boolean) => boolean }) {
		this.commands.push(c);
		return c;
	}
	addStatusBarItem() {
		const e = el();
		this.statusBar.push(e);
		return e;
	}
	addSettingTab(_t: unknown) {}
	async loadData() {
		return this.data;
	}
	async saveData(d: unknown) {
		this.data = JSON.parse(JSON.stringify(d));
	}
	onload(): void | Promise<void> {}
	onunload(): void {}
}

export class Modal {
	contentEl = el();
	isOpen = false;
	constructor(public app: App) {}
	open() {
		this.isOpen = true;
		openedModals.push(this);
		this.onOpen();
	}
	close() {
		if (!this.isOpen) return;
		this.isOpen = false;
		this.onClose();
	}
	onOpen(): void {}
	onClose(): void {}
}

export class PluginSettingTab {
	containerEl = el();
	settingItems: unknown[] = [];
	updates = 0;
	domRefreshes = 0;
	constructor(
		public app: App,
		public plugin: unknown,
	) {}
	display(): void {}
	getSettingDefinitions(): unknown[] {
		return [];
	}
	update(): void {
		this.updates++;
		this.settingItems = this.getSettingDefinitions();
	}
	refreshDomState(): void {
		this.domRefreshes++;
	}
	getControlValue(key: string): unknown {
		return (this.plugin as { settings: Record<string, unknown> }).settings[key];
	}
	setControlValue(key: string, value: unknown): void | Promise<void> {
		(this.plugin as { settings: Record<string, unknown> }).settings[key] = value;
	}
}

function chain(): any {
	const handler: ProxyHandler<any> = {
		get: (_t, prop) => {
			if (prop === "inputEl") return { type: "text" };
			return (...args: any[]) => {
				const cb = args[0];
				if (typeof cb === "function" && /^add/.test(String(prop))) cb(chain());
				return proxy;
			};
		},
	};
	const proxy: any = new Proxy({}, handler);
	return proxy;
}

export class Setting {
	constructor(_el: unknown) {
		return chain();
	}
}

export class SecretComponent {
	value = "";
	changed?: (v: string | null) => unknown;
	constructor(_app: unknown, _el: unknown) {}
	setValue(v: string) {
		this.value = v;
		return this;
	}
	onChange(cb: (v: string | null) => unknown) {
		this.changed = cb;
		return this;
	}
}

export function debounce<T extends (...a: any[]) => void>(fn: T) {
	return fn;
}
