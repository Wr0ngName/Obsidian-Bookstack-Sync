import { describe, expect, it } from "vitest";
import {
	BookStackClient,
	BookStackError,
	normalizeBaseUrl,
	stripExportHeader,
	truncateName,
	validateBaseUrl,
} from "../../src/core/bookstack-api";
import { HttpRequest, HttpResponse } from "../../src/core/http";

type Handler = (req: HttpRequest) => HttpResponse | Promise<HttpResponse> | Error;

function client(handlers: Handler[], opts: { baseUrl?: string } = {}) {
	const calls: HttpRequest[] = [];
	const sleeps: number[] = [];
	let i = 0;
	const c = new BookStackClient({
		baseUrl: opts.baseUrl ?? "https://bs.test/",
		tokenId: " id ",
		tokenSecret: "secret",
		transport: async (req) => {
			calls.push(req);
			const h = handlers[Math.min(i++, handlers.length - 1)];
			const r = await h(req);
			if (r instanceof Error) throw r;
			return r;
		},
		sleep: async (ms) => {
			sleeps.push(ms);
		},
	});
	return { c, calls, sleeps };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({
	status,
	headers,
	text: typeof body === "string" ? body : JSON.stringify(body),
});

describe("BookStackClient", () => {
	it("sends auth and builds URLs from a sloppy base URL", async () => {
		const { c, calls } = client([() => json(200, { data: [], total: 0 })], { baseUrl: " https://bs.test/api/ " });
		await c.listShelves();
		expect(calls[0].url).toBe("https://bs.test/api/shelves?count=500&offset=0");
		expect(calls[0].headers.Authorization).toBe("Token id:secret");
	});

	it("paginates until total is reached", async () => {
		const page = (n: number, from: number) => Array.from({ length: n }, (_, k) => ({ id: from + k, name: `b${from + k}` }));
		const { c, calls } = client([
			() => json(200, { data: page(500, 0), total: 700 }),
			() => json(200, { data: page(200, 500), total: 700 }),
		]);
		const books = await c.listBooks();
		expect(books).toHaveLength(700);
		expect(calls.map((x) => x.url.split("?")[1])).toEqual(["count=500&offset=0", "count=500&offset=500"]);
	});

	it("filters draft pages", async () => {
		const { c } = client([() => json(200, { data: [{ id: 1, draft: false }, { id: 2, draft: true }], total: 2 })]);
		expect((await c.listPages()).map((p) => p.id)).toEqual([1]);
	});

	it("retries 429 honouring Retry-After, then succeeds", async () => {
		const { c, sleeps } = client([
			() => json(429, { error: { message: "Too many" } }, { "retry-after": "3" }),
			() => json(200, { data: [], total: 0 }),
		]);
		await c.listChapters();
		expect(sleeps).toEqual([3250]);
	});

	it("retries 5xx and network errors with exponential back-off", async () => {
		const { c, sleeps } = client([
			() => new Error("ECONNRESET"),
			() => json(503, "down"),
			() => json(500, "boom"),
			() => json(200, { data: [], total: 0 }),
		]);
		await c.listBooks();
		expect(sleeps).toEqual([500, 1000, 2000]);
	});

	it("gives up with typed errors", async () => {
		await expect(client([() => new Error("ENOTFOUND")]).c.listBooks()).rejects.toMatchObject({ kind: "network" });
		await expect(client([() => json(429, "")]).c.listBooks()).rejects.toMatchObject({ kind: "rate_limit" });
		await expect(client([() => json(401, { error: { message: "No token" } })]).c.listBooks()).rejects.toMatchObject({
			kind: "auth",
			status: 401,
		});
		await expect(client([() => json(404, { error: { message: "nope" } })]).c.getPage(1)).rejects.toMatchObject({
			kind: "not_found",
		});
		const v = await client([() => json(422, { error: { message: "invalid", validation: { name: ["too long"] } } })])
			.c.createBook("x")
			.catch((e) => e);
		expect(v).toBeInstanceOf(BookStackError);
		expect(v.kind).toBe("validation");
		expect(v.message).toContain("too long");
		expect(v.fatal).toBe(false);
	});

	it("tells a refused action (non-fatal) from a token that may not use the API (fatal)", async () => {
		const refused = await client([() => json(403, { error: { message: "You do not have permission to perform the requested action." } })])
			.c.updatePage(1, { markdown: "x" })
			.catch((e) => e);
		expect(refused).toMatchObject({ kind: "forbidden", status: 403 });
		expect(refused.fatal).toBe(false);
		const noApi = await client([
			() => json(403, { error: { message: "The owner of the used API token does not have permission to make API calls" } }),
		])
			.c.listBooks()
			.catch((e) => e);
		expect(noApi).toMatchObject({ kind: "auth" });
		expect(noApi.fatal).toBe(true);
		expect(noApi.message).toMatch(/Access system API/);
	});

	it("reports an HTML login page (wrong base URL) as a config error", async () => {
		await expect(client([() => json(200, "<html>login</html>")]).c.listBooks()).rejects.toMatchObject({ kind: "config" });
	});

	it("refuses to run without a valid base URL", async () => {
		await expect(client([() => json(200, {})], { baseUrl: "bs.test" }).c.listBooks()).rejects.toMatchObject({
			kind: "config",
		});
	});

	it("sends empty content as an empty paragraph (BookStack rejects blank markdown)", async () => {
		const { c, calls } = client([() => json(200, { id: 1 })]);
		await c.createPage({ book_id: 3 }, "n", "  \n", []);
		expect(JSON.parse(calls[0].body as string)).toEqual({ book_id: 3, name: "n", html: "<p></p>", tags: [] });
	});

	it("moves pages with chapter_id taking precedence over book_id", async () => {
		const { c, calls } = client([() => json(200, { id: 1 })]);
		await c.updatePage(1, { chapter_id: 5, book_id: 2 });
		expect(JSON.parse(calls[0].body as string)).toEqual({ chapter_id: 5 });
	});

	it("reads markdown pages directly and converts WYSIWYG pages via export", async () => {
		const md = client([
			() => json(200, { id: 1, name: "P", editor: "markdown", markdown: "body", book_id: 2, chapter_id: null, updated_at: "u", revision_count: 3, tags: [{ name: "a", value: "" }] }),
		]);
		expect(await md.c.getPageContent(1)).toEqual({
			id: 1,
			name: "P",
			book_id: 2,
			chapter_id: null,
			markdown: "body",
			tags: [{ name: "a", value: "" }],
			rev: "u#3",
			rawHtml: "",
		});
		const html = client([
			() => json(200, { id: 1, name: "P", editor: "wysiwyg", markdown: "", book_id: 2, chapter_id: 0, updated_at: "u" }),
			() => json(200, "# P\n\nConverted"),
		]);
		const r = await html.c.getPageContent(1);
		expect(r.markdown).toBe("Converted");
		expect(r.chapter_id).toBeNull();
		expect(html.calls[1].url).toMatch(/pages\/1\/export\/markdown$/);
	});

	it("adds a book to a shelf without dropping existing books", async () => {
		const { c, calls } = client([() => json(200, { id: 9, books: [{ id: 1 }, { id: 2 }] }), () => json(200, { id: 9 })]);
		await c.addBookToShelf(9, 3);
		expect(JSON.parse(calls[1].body as string)).toEqual({ books: [1, 2, 3] });
	});
});

describe("helpers", () => {
	it("normalizes and validates base URLs", () => {
		expect(normalizeBaseUrl("https://x.y/api/")).toBe("https://x.y");
		expect(validateBaseUrl("")).toMatch(/not set/);
		expect(validateBaseUrl("ftp://x")).toMatch(/http/);
		expect(validateBaseUrl("http://localhost:6875")).toBeNull();
	});
	it("truncates names to 255 characters", () => {
		expect(truncateName("x".repeat(300))).toHaveLength(255);
		expect(truncateName("  a  ")).toBe("a");
	});
	it("strips only the matching export header", () => {
		expect(stripExportHeader("# Title\n\nBody", "Title")).toBe("Body");
		expect(stripExportHeader("# Other\n\nBody", "Title")).toBe("# Other\n\nBody");
		expect(stripExportHeader("# Title", "Title")).toBe("");
	});
});

describe("BookStackClient robustness (code review)", () => {
	it("pages by what BookStack returned: a server capped below 500 items per page lists everything", async () => {
		const items = (from: number, n: number) => Array.from({ length: n }, (_, k) => ({ id: from + k, name: `S${from + k}` }));
		const { c, calls } = client([
			(r) => json(200, { data: items(Number(/offset=(\d+)/.exec(r.url)![1]), 100), total: 250 }),
			(r) => json(200, { data: items(Number(/offset=(\d+)/.exec(r.url)![1]), 100), total: 250 }),
			(r) => json(200, { data: items(Number(/offset=(\d+)/.exec(r.url)![1]), 50), total: 250 }),
		]);
		const all = await c.listShelves();
		expect(all.map((s) => s.id)).toEqual(Array.from({ length: 250 }, (_, k) => k));
		expect(calls.map((r) => /offset=(\d+)/.exec(r.url)![1])).toEqual(["0", "100", "200"]);
	});

	it("a listing that ends short of its announced total stops the sync instead of looking like deletions", async () => {
		const { c } = client([() => json(200, { data: [{ id: 1, name: "A" }], total: 3 }), () => json(200, { data: [], total: 3 })]);
		await expect(c.listShelves()).rejects.toThrow(/listed 1 of 3/);
	});

	it("never repeats a creating request after a lost answer or a server error (it may have been done)", async () => {
		for (const failure of [new Error("connection reset"), json(504, "gateway timeout"), json(500, { error: { message: "boom" } })]) {
			const { c, calls } = client([() => failure, () => json(200, { id: 9, name: "P" })]);
			await expect(c.createPage({ book_id: 1 }, "P", "x", [])).rejects.toBeInstanceOf(BookStackError);
			expect(calls).toHaveLength(1);
		}
		// "too many requests": nothing was done, repeated after waiting
		const { c, calls } = client([() => json(429, "slow down", { "retry-after": "1" }), () => json(200, { id: 9, name: "P" })]);
		expect((await c.createPage({ book_id: 1 }, "P", "x", [])).id).toBe(9);
		expect(calls).toHaveLength(2);
	});

	it("reading requests are still retried after a server error", async () => {
		const { c, calls } = client([() => json(503, "busy"), () => json(200, { data: [], total: 0 })]);
		await c.listShelves();
		expect(calls).toHaveLength(2);
	});

	it("an expired token is said as such (auth, stops the sync); a refusal keeps BookStack's own words", async () => {
		const { c } = client([() => json(403, { error: { message: "The authorization token used has expired" } })]);
		await expect(c.listShelves()).rejects.toMatchObject({ kind: "auth", message: expect.stringMatching(/API token has expired/) });
		const { c: c2 } = client([() => json(403, { error: { message: "You do not have permission to access the requested page." } })]);
		await expect(c2.getPage(5)).rejects.toMatchObject({ kind: "forbidden", message: expect.stringMatching(/You do not have permission/) });
	});

	it("every request has a time limit; downloads and uploads a longer one", async () => {
		const { c, calls } = client([() => json(200, { data: [], total: 0 }), () => ({ status: 200, headers: {}, text: "", bytes: new Uint8Array([1]) })]);
		await c.listShelves();
		await c.downloadImage(3);
		expect(calls[0].timeoutMs).toBe(60_000);
		expect(calls[1].timeoutMs).toBe(300_000);
	});
});
