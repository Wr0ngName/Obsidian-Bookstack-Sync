import { HttpMethod, Transport } from "./http";
import { Logger, silentLogger } from "./logger";

export type ErrorKind =
	| "config" // bad base URL / response is not the BookStack API
	| "auth" // 401, or 403 "not allowed to use the API": nothing can work with this token
	| "forbidden" // 403 on one action: this user may not do THAT (edit/create/delete/move…)
	| "not_found" // 404
	| "validation" // 422
	| "rate_limit" // 429 after retries
	| "server" // 5xx after retries, other unexpected statuses
	| "network"; // transport failure after retries

export class BookStackError extends Error {
	constructor(
		public kind: ErrorKind,
		message: string,
		public status?: number,
		public details?: unknown,
	) {
		super(message);
		this.name = "BookStackError";
	}

	/** Errors that make continuing a sync run pointless. */
	get fatal(): boolean {
		return this.kind === "auth" || this.kind === "config" || this.kind === "network" || this.kind === "rate_limit";
	}
}

export interface ApiTag {
	name: string;
	value: string;
}

export interface ApiShelf {
	id: number;
	name: string;
	updated_at: string;
}
export interface ApiShelfDetail extends ApiShelf {
	books: { id: number; name: string }[];
}
export interface ApiBook {
	id: number;
	name: string;
	updated_at: string;
}
export interface ApiChapter {
	id: number;
	name: string;
	book_id: number;
	updated_at: string;
}
export interface ApiPage {
	id: number;
	name: string;
	book_id: number;
	chapter_id: number | null;
	draft?: boolean;
	template?: boolean;
	updated_at: string;
	revision_count?: number;
	editor?: string;
	slug?: string;
	book_slug?: string;
}
export interface ApiPageDetail extends ApiPage {
	markdown?: string;
	html?: string;
	/** the HTML as stored (heading anchors, includes not expanded) */
	raw_html?: string;
	tags?: { name: string; value: string; order?: number }[];
}

export type PermissionTarget = "bookshelf" | "book" | "chapter" | "page";

export interface ApiPermissionFlags {
	view: boolean;
	create: boolean;
	update: boolean;
	delete: boolean;
}
export interface ApiRolePermission extends ApiPermissionFlags {
	role_id: number;
	role?: { id: number; display_name: string };
}
export interface ApiContentPermissions {
	owner: { id: number; name: string; slug?: string };
	role_permissions: ApiRolePermission[];
	fallback_permissions: { inheriting: boolean } & Partial<Record<keyof ApiPermissionFlags, boolean | null>>;
}
export interface ApiPermissionsUpdate {
	owner_id?: number;
	role_permissions: (ApiPermissionFlags & { role_id: number })[];
	fallback_permissions: { inheriting: boolean } & Partial<ApiPermissionFlags>;
}
export interface ApiRole {
	id: number;
	display_name: string;
	system_name?: string | null;
}

export interface ApiImage {
	id: number;
	name: string;
	url: string;
	path: string;
	type: string;
	uploaded_to: number;
}
export interface ApiAttachment {
	id: number;
	name: string;
	extension: string;
	external: boolean;
	uploaded_to: number;
	/** base64 file content (uploaded files only) */
	content?: string;
}

/** Content of a page as seen by the sync engine. */
export interface PageContent {
	id: number;
	name: string;
	book_id: number;
	chapter_id: number | null;
	markdown: string;
	tags: ApiTag[];
	rev: string;
	/** stored HTML: BookStack's heading anchors */
	rawHtml: string;
}

export interface ClientOptions {
	baseUrl: string;
	tokenId: string;
	tokenSecret: string;
	transport: Transport;
	logger?: Logger;
	/** Retries for 429 / 5xx / network failures. */
	maxRetries?: number;
	/** Injected for tests. */
	/** Waits between retries. Supplied by the host (Obsidian: window timers; tests: Node timers). */
	sleep: (ms: number) => Promise<void>;
	/** Upper bound for a single back-off wait. */
	maxBackoffMs?: number;
}

export const MAX_NAME_LENGTH = 255;
const PAGE_SIZE = 500;
/** Without an answer after this long, a request fails (a hung connection must not freeze syncing). */
const REQUEST_TIMEOUT_MS = 60_000;
/** Uploads and downloads of files (up to the download limit) on slow connections. */
const UPLOAD_TIMEOUT_MS = 300_000;

/** Page revision marker: `updated_at` alone has 1s resolution, revision_count disambiguates. */
export function pageRev(p: { updated_at: string; revision_count?: number }): string {
	return `${p.updated_at}#${p.revision_count ?? ""}`;
}

export function truncateName(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length <= MAX_NAME_LENGTH) return trimmed;
	return Array.from(trimmed).slice(0, MAX_NAME_LENGTH).join("").slice(0, MAX_NAME_LENGTH);
}

export function normalizeBaseUrl(url: string): string {
	let u = (url ?? "").trim();
	u = u.replace(/\/+$/, "");
	u = u.replace(/\/api$/i, "");
	return u;
}

export function validateBaseUrl(url: string): string | null {
	const u = normalizeBaseUrl(url);
	if (!u) return "BookStack URL is not set.";
	if (!/^https?:\/\/[^/\s]+/i.test(u)) return "BookStack URL must start with http:// or https://";
	return null;
}

export class BookStackClient {
	readonly baseUrl: string;
	private readonly auth: string;
	private readonly transport: Transport;
	private readonly log: Logger;
	private readonly maxRetries: number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly maxBackoffMs: number;

	constructor(opts: ClientOptions) {
		this.baseUrl = normalizeBaseUrl(opts.baseUrl);
		this.auth = `Token ${opts.tokenId.trim()}:${opts.tokenSecret.trim()}`;
		this.transport = opts.transport;
		this.log = opts.logger ?? silentLogger;
		this.maxRetries = opts.maxRetries ?? 4;
		this.sleep = opts.sleep;
		this.maxBackoffMs = opts.maxBackoffMs ?? 60000;
	}

	// ------------------------------------------------------------------ core

	private backoff(attempt: number, retryAfter?: string): number {
		if (retryAfter !== undefined) {
			const secs = Number(retryAfter);
			if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000 + 250, this.maxBackoffMs);
			const date = Date.parse(retryAfter);
			if (!Number.isNaN(date)) return Math.min(Math.max(date - Date.now(), 0) + 250, this.maxBackoffMs);
		}
		return Math.min(500 * 2 ** attempt, this.maxBackoffMs);
	}

	async request<T>(method: HttpMethod, path: string, body?: unknown, raw: boolean | "bytes" | "headers" = false): Promise<T> {
		const err = validateBaseUrl(this.baseUrl);
		if (err) throw new BookStackError("config", err);
		const url = `${this.baseUrl}/api/${path.replace(/^\/+/, "")}`;
		const headers: Record<string, string> = { Authorization: this.auth, Accept: "application/json" };
		let payload: string | Uint8Array | undefined;
		if (body instanceof MultipartBody) {
			headers["Content-Type"] = body.contentType;
			payload = body.data;
		} else if (body !== undefined) {
			headers["Content-Type"] = "application/json";
			payload = JSON.stringify(body);
		}

		// A POST creates something (page, image, attachment…): after a lost answer, a timeout or a
		// server error it may have been done already — repeating it could create a duplicate. It is
		// only repeated when BookStack says it did nothing (429); the next sync reconciles the rest.
		const repeatable = method !== "POST";
		// uploads and downloads may legitimately take long; anything else answers quickly
		const timeoutMs = raw === "bytes" || body instanceof MultipartBody ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS;
		for (let attempt = 0; ; attempt++) {
			let res;
			try {
				res = await this.transport({ method, url, headers, body: payload, timeoutMs });
			} catch (e) {
				if (repeatable && attempt < this.maxRetries) {
					const wait = this.backoff(attempt);
					this.log.warn(`${method} ${path}: network error, retrying in ${wait}ms`, e);
					await this.sleep(wait);
					continue;
				}
				throw new BookStackError("network", `Cannot reach BookStack at ${this.baseUrl}: ${(e as Error)?.message ?? e}`);
			}

			const { status } = res;
			if (status === 429 || status === 502 || status === 503 || status === 504) {
				if ((repeatable || status === 429) && attempt < this.maxRetries) {
					const wait = this.backoff(attempt, res.headers["retry-after"]);
					this.log.warn(`${method} ${path}: HTTP ${status}, retrying in ${wait}ms`);
					await this.sleep(wait);
					continue;
				}
				throw new BookStackError(
					status === 429 ? "rate_limit" : "server",
					status === 429 ? "BookStack API rate limit exceeded" : `BookStack unavailable (HTTP ${status})`,
					status,
				);
			}

			if (status >= 200 && status < 300) {
				if (raw === "headers") return res.headers as unknown as T;
				if (raw === "bytes") return (res.bytes ?? new TextEncoder().encode(res.text)) as unknown as T;
				if (status === 204 || res.text === "") return undefined as T;
				if (raw) return res.text as unknown as T;
				try {
					return JSON.parse(res.text) as T;
				} catch {
					throw new BookStackError(
						"config",
						`Unexpected non-JSON response from ${url}. Is the base URL correct (without /api)?`,
						status,
					);
				}
			}

			let message = `HTTP ${status}`;
			let details: unknown;
			try {
				const parsed = JSON.parse(res.text) as { error?: { message?: unknown; validation?: unknown } } | null;
				if (typeof parsed?.error?.message === "string" && parsed.error.message) message = parsed.error.message;
				details = parsed?.error?.validation;
			} catch {
				/* not JSON */
			}
			if (status === 401) {
				throw new BookStackError(
					"auth",
					`BookStack rejected the API token (HTTP 401): ${message}. Check the token ID and secret in the plugin settings.`,
					status,
				);
			}
			// the token itself cannot be used (no API access, or expired): nothing can work with it
			if (status === 403 && /expired/i.test(message)) {
				throw new BookStackError(
					"auth",
					`BookStack's API token has expired (HTTP 403): ${message}. Create a new token in BookStack (your profile → API Tokens) and enter it in the plugin settings.`,
					status,
				);
			}
			if (status === 403 && /make API calls|access the API|API access/i.test(message)) {
				throw new BookStackError(
					"auth",
					`The API token's user is not allowed to use the BookStack API (HTTP 403): ${message}. In BookStack, give that user's role the "Access system API" permission.`,
					status,
				);
			}
			if (status === 403) {
				// a permission on THIS action is missing: the rest of the sync can go on
				throw new BookStackError("forbidden", `BookStack refused this action — no permission (${method} ${path}): ${message}`, status);
			}
			if (status === 404) throw new BookStackError("not_found", `${method} ${path}: ${message}`, status);
			if (status === 422) {
				const v = details ? ` ${JSON.stringify(details)}` : "";
				throw new BookStackError("validation", `${method} ${path}: ${message}${v}`, status, details);
			}
			if (status >= 500 && repeatable && attempt < this.maxRetries) {
				const wait = this.backoff(attempt);
				this.log.warn(`${method} ${path}: HTTP ${status}, retrying in ${wait}ms`);
				await this.sleep(wait);
				continue;
			}
			throw new BookStackError("server", `${method} ${path}: ${message}`, status);
		}
	}

	private async listAll<T>(endpoint: string): Promise<T[]> {
		const out: T[] = [];
		// BookStack may return fewer than asked (its API_MAX_ITEM_COUNT can be lower than PAGE_SIZE):
		// advance by what actually came back, or items would be skipped (and taken for deleted)
		for (let offset = 0; ; ) {
			const res = await this.request<{ data?: T[]; total?: number }>(
				"GET",
				`${endpoint}?count=${PAGE_SIZE}&offset=${offset}`,
			);
			if (!res || !Array.isArray(res.data)) {
				throw new BookStackError("config", `Unexpected listing response for ${endpoint}`);
			}
			out.push(...res.data);
			offset += res.data.length;
			const total = typeof res.total === "number" ? res.total : out.length;
			if (out.length >= total) break;
			if (res.data.length === 0) {
				// fewer than BookStack announced (deleted meanwhile?): an incomplete list must not
				// make items look deleted — stop this sync, the next one lists again
				throw new BookStackError("server", `BookStack listed ${out.length} of ${total} ${endpoint}; syncing stopped (nothing changed), will retry`);
			}
		}
		return out;
	}

	// --------------------------------------------------------------- reading

	listShelves(): Promise<ApiShelf[]> {
		return this.listAll<ApiShelf>("shelves");
	}
	listBooks(): Promise<ApiBook[]> {
		return this.listAll<ApiBook>("books");
	}
	listChapters(): Promise<ApiChapter[]> {
		return this.listAll<ApiChapter>("chapters");
	}
	async listPages(): Promise<ApiPage[]> {
		const pages = await this.listAll<ApiPage>("pages");
		return pages.filter((p) => !p.draft);
	}
	getShelf(id: number): Promise<ApiShelfDetail> {
		return this.request<ApiShelfDetail>("GET", `shelves/${id}`);
	}
	getPage(id: number): Promise<ApiPageDetail> {
		return this.request<ApiPageDetail>("GET", `pages/${id}`);
	}

	/** Page body as markdown regardless of the editor used in BookStack. */
	async getPageContent(id: number): Promise<PageContent> {
		const page = await this.getPage(id);
		let markdown: string;
		if (page.editor === "markdown" || (page.markdown ?? "") !== "") {
			markdown = page.markdown ?? "";
		} else {
			// WYSIWYG page: let BookStack convert, then drop the "# Title" header it prepends.
			const exported = await this.request<string>("GET", `pages/${id}/export/markdown`, undefined, true);
			markdown = stripExportHeader(exported ?? "", page.name);
		}
		return {
			id: page.id,
			name: page.name,
			book_id: page.book_id,
			chapter_id: page.chapter_id || null,
			markdown,
			tags: (page.tags ?? []).map((t) => ({ name: t.name, value: t.value ?? "" })),
			rev: pageRev(page),
			rawHtml: page.raw_html ?? page.html ?? "",
		};
	}

	/** BookStack's own address (APP_URL), if this version tells it (GET /api/system). */
	async systemBaseUrl(): Promise<string | undefined> {
		try {
			const s = await this.request<{ base_url?: string }>("GET", "system");
			return typeof s?.base_url === "string" && s.base_url !== "" ? s.base_url.replace(/\/+$/, "") : undefined;
		} catch (err) {
			if (err instanceof BookStackError && err.fatal) throw err;
			return undefined; // older BookStack: only the configured address is recognised
		}
	}

	// --------------------------------------------------------------- writing

	createShelf(name: string): Promise<ApiShelf> {
		return this.request<ApiShelf>("POST", "shelves", { name: truncateName(name) });
	}
	renameShelf(id: number, name: string): Promise<ApiShelf> {
		return this.request<ApiShelf>("PUT", `shelves/${id}`, { name: truncateName(name) });
	}
	setShelfBooks(id: number, bookIds: number[]): Promise<ApiShelf> {
		return this.request<ApiShelf>("PUT", `shelves/${id}`, { books: Array.from(new Set(bookIds)) });
	}
	async addBookToShelf(shelfId: number, bookId: number): Promise<void> {
		const shelf = await this.getShelf(shelfId);
		const ids = (shelf.books ?? []).map((b) => b.id);
		if (!ids.includes(bookId)) await this.setShelfBooks(shelfId, [...ids, bookId]);
	}
	async removeBookFromShelf(shelfId: number, bookId: number): Promise<void> {
		const shelf = await this.getShelf(shelfId);
		const ids = (shelf.books ?? []).map((b) => b.id);
		if (ids.includes(bookId)) await this.setShelfBooks(shelfId, ids.filter((i) => i !== bookId));
	}
	deleteShelf(id: number): Promise<void> {
		return this.request<void>("DELETE", `shelves/${id}`);
	}

	createBook(name: string): Promise<ApiBook> {
		return this.request<ApiBook>("POST", "books", { name: truncateName(name) });
	}
	renameBook(id: number, name: string): Promise<ApiBook> {
		return this.request<ApiBook>("PUT", `books/${id}`, { name: truncateName(name) });
	}
	deleteBook(id: number): Promise<void> {
		return this.request<void>("DELETE", `books/${id}`);
	}

	createChapter(bookId: number, name: string): Promise<ApiChapter> {
		return this.request<ApiChapter>("POST", "chapters", { book_id: bookId, name: truncateName(name) });
	}
	updateChapter(id: number, data: { name?: string; book_id?: number }): Promise<ApiChapter> {
		const body: Record<string, unknown> = {};
		if (data.name !== undefined) body.name = truncateName(data.name);
		if (data.book_id !== undefined) body.book_id = data.book_id;
		return this.request<ApiChapter>("PUT", `chapters/${id}`, body);
	}
	deleteChapter(id: number): Promise<void> {
		return this.request<void>("DELETE", `chapters/${id}`);
	}

	createPage(
		parent: { book_id: number } | { chapter_id: number },
		name: string,
		markdown: string,
		tags: ApiTag[],
	): Promise<ApiPageDetail> {
		return this.request<ApiPageDetail>("POST", "pages", {
			...parent,
			name: truncateName(name),
			...contentBody(markdown),
			tags,
		});
	}
	updatePage(
		id: number,
		data: { name?: string; markdown?: string; tags?: ApiTag[]; book_id?: number; chapter_id?: number },
	): Promise<ApiPageDetail> {
		const body: Record<string, unknown> = {};
		if (data.name !== undefined) body.name = truncateName(data.name);
		if (data.markdown !== undefined) Object.assign(body, contentBody(data.markdown));
		if (data.tags !== undefined) body.tags = data.tags;
		if (data.chapter_id !== undefined) body.chapter_id = data.chapter_id;
		else if (data.book_id !== undefined) body.book_id = data.book_id;
		return this.request<ApiPageDetail>("PUT", `pages/${id}`, body);
	}
	deletePage(id: number): Promise<void> {
		return this.request<void>("DELETE", `pages/${id}`);
	}

	// ---------------------------------------------------------- page assets

	/** Upload an image to a page's gallery; the returned URL is stable across replaceImage(). */
	async uploadImage(pageId: number, name: string, data: Uint8Array): Promise<{ id: number; url: string }> {
		const body = new MultipartBody(
			{ type: "gallery", uploaded_to: String(pageId), name: truncateName(name) },
			{ field: "image", name, data },
		);
		const r = await this.request<{ id: number; url: string }>("POST", "image-gallery", body);
		return { id: r.id, url: r.url };
	}
	async replaceImage(id: number, name: string, data: Uint8Array): Promise<{ id: number; url: string }> {
		// multipart PUT is only understood by Laravel through method spoofing
		const body = new MultipartBody({ _method: "PUT", name: truncateName(name) }, { field: "image", name, data });
		const r = await this.request<{ id: number; url: string }>("POST", `image-gallery/${id}`, body);
		return { id: r.id, url: r.url };
	}
	deleteImage(id: number): Promise<void> {
		return this.request<void>("DELETE", `image-gallery/${id}`);
	}

	async uploadAttachment(pageId: number, name: string, data: Uint8Array): Promise<{ id: number; url: string }> {
		const body = new MultipartBody({ uploaded_to: String(pageId), name: truncateName(name) }, { field: "file", name, data });
		const r = await this.request<{ id: number }>("POST", "attachments", body);
		return { id: r.id, url: this.attachmentUrl(r.id) };
	}
	async replaceAttachment(id: number, name: string, data: Uint8Array): Promise<{ id: number; url: string }> {
		const body = new MultipartBody({ _method: "PUT", name: truncateName(name) }, { field: "file", name, data });
		await this.request<unknown>("POST", `attachments/${id}`, body);
		return { id, url: this.attachmentUrl(id) };
	}
	deleteAttachment(id: number): Promise<void> {
		return this.request<void>("DELETE", `attachments/${id}`);
	}
	/** Image record for an `/uploads/images/...` path (host-independent), or null if not visible. */
	async findImageByPath(path: string): Promise<ApiImage | null> {
		const res = await this.request<{ data?: ApiImage[] }>(
			"GET",
			`image-gallery?count=1&filter[path]=${encodeURIComponent(path)}`,
		);
		return res?.data?.[0] ?? null;
	}
	/** The size of a gallery image in bytes, asked before downloading it (null: BookStack did not say). */
	async imageSize(id: number): Promise<number | null> {
		const h = await this.request<Record<string, string>>("HEAD", `image-gallery/${id}/data`, undefined, "headers");
		const n = Number(h["content-length"]);
		return h["content-length"] !== undefined && Number.isFinite(n) ? n : null;
	}
	downloadImage(id: number): Promise<Uint8Array> {
		return this.request<Uint8Array>("GET", `image-gallery/${id}/data`, undefined, "bytes");
	}
	getAttachment(id: number): Promise<ApiAttachment> {
		return this.request<ApiAttachment>("GET", `attachments/${id}`);
	}

	// ---------------------------------------------------------- permissions

	getPermissions(type: PermissionTarget, id: number): Promise<ApiContentPermissions> {
		return this.request<ApiContentPermissions>("GET", `content-permissions/${type}/${id}`);
	}
	setPermissions(type: PermissionTarget, id: number, body: ApiPermissionsUpdate): Promise<ApiContentPermissions> {
		return this.request<ApiContentPermissions>("PUT", `content-permissions/${type}/${id}`, body);
	}
	/** Needs the "Manage roles" permission; callers must cope with an auth error. */
	async listRoles(): Promise<ApiRole[]> {
		return this.listAll<ApiRole>("roles");
	}

	attachmentUrl(id: number): string {
		return `${this.baseUrl}/attachments/${id}`;
	}

	/** Cheap authenticated call used by the settings "Test connection" button. */
	async ping(): Promise<number> {
		const res = await this.request<{ total?: number }>("GET", "shelves?count=1");
		return res?.total ?? 0;
	}
}

const MIME: Record<string, string> = {
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
	svg: "image/svg+xml",
	pdf: "application/pdf",
	txt: "text/plain",
	zip: "application/zip",
};

export function mimeOf(name: string): string {
	const ext = name.split(".").pop()?.toLowerCase() ?? "";
	return MIME[ext] ?? "application/octet-stream";
}

/** multipart/form-data body built by hand (works with any transport, including requestUrl). */
export class MultipartBody {
	readonly contentType: string;
	readonly data: Uint8Array;

	constructor(fields: Record<string, string>, file: { field: string; name: string; data: Uint8Array }) {
		const boundary = `----bsync${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
		const CRLF = "\r\n";
		const enc = new TextEncoder();
		const quote = (v: string) => v.replace(/[\r\n"]/g, "_");
		const parts: Uint8Array[] = [];
		for (const [k, v] of Object.entries(fields)) {
			parts.push(enc.encode(`--${boundary}${CRLF}Content-Disposition: form-data; name="${k}"${CRLF}${CRLF}${v}${CRLF}`));
		}
		parts.push(
			enc.encode(
				`--${boundary}${CRLF}Content-Disposition: form-data; name="${file.field}"; filename="${quote(file.name)}"${CRLF}` +
					`Content-Type: ${mimeOf(file.name)}${CRLF}${CRLF}`,
			),
		);
		parts.push(file.data);
		parts.push(enc.encode(`${CRLF}--${boundary}--${CRLF}`));
		const total = parts.reduce((n, p) => n + p.length, 0);
		this.data = new Uint8Array(total);
		let o = 0;
		for (const p of parts) {
			this.data.set(p, o);
			o += p.length;
		}
		this.contentType = `multipart/form-data; boundary=${boundary}`;
	}
}

/** BookStack rejects empty/whitespace markdown; an empty paragraph round-trips to "". */
function contentBody(markdown: string): { markdown: string } | { html: string } {
	return markdown.trim() === "" ? { html: "<p></p>" } : { markdown };
}

export function stripExportHeader(exported: string, name: string): string {
	const text = exported.replace(/\r\n/g, "\n");
	const nl = text.indexOf("\n");
	const first = nl === -1 ? text : text.slice(0, nl);
	if (first.startsWith("# ") && first.slice(2).trim() === name.trim()) {
		return text.slice(nl === -1 ? text.length : nl + 1).replace(/^\n/, "");
	}
	return text;
}
