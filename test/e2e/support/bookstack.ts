/** Direct access to the throw-away BookStack (admin token): seed it, and check what it really has. */
const BASE = process.env.BOOKSTACK_URL ?? "http://bookstack";
/** the address the plugin writes BookStack links with (its configured URL in the test vault) */
export const BOOKSTACK_LINK = "http://bookstack";
const AUTH = "Token integrationtesttokenid:integrationtesttokensecret";

export async function bs<T = any>(method: string, path: string, body?: unknown): Promise<T> {
	const r = await fetch(`${BASE}/api/${path}`, {
		method,
		headers: { Authorization: AUTH, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
	});
	const text = await r.text();
	if (!r.ok) throw new Error(`${method} ${path}: HTTP ${r.status} ${text.slice(0, 300)}`);
	return (text ? JSON.parse(text) : undefined) as T;
}

export async function wipe(): Promise<void> {
	for (const b of (await bs<{ data: { id: number }[] }>("GET", "books?count=500")).data) await bs("DELETE", `books/${b.id}`);
	for (const s of (await bs<{ data: { id: number }[] }>("GET", "shelves?count=500")).data) await bs("DELETE", `shelves/${s.id}`);
	// chapters/pages left without a book by an interrupted run would show up in every later test
	for (const c of (await bs<{ data: { id: number }[] }>("GET", "chapters?count=500")).data) await bs("DELETE", `chapters/${c.id}`);
	for (const p of (await bs<{ data: { id: number }[] }>("GET", "pages?count=500")).data) await bs("DELETE", `pages/${p.id}`);
}

/** Shelf / Book A / (Intro, Chapter 1 / Details) — the same layout as the integration tests. */
export async function seed() {
	const book = await bs<{ id: number }>("POST", "books", { name: "Book A" });
	const shelf = await bs<{ id: number }>("POST", "shelves", { name: "Shelf", books: [book.id] });
	const chapter = await bs<{ id: number }>("POST", "chapters", { book_id: book.id, name: "Chapter 1" });
	const intro = await bs<{ id: number }>("POST", "pages", {
		book_id: book.id,
		name: "Intro",
		markdown: "# Hello\n\nSome **text**.",
		tags: [{ name: "topic", value: "getting started" }],
	});
	const details = await bs<{ id: number }>("POST", "pages", { chapter_id: chapter.id, name: "Details", markdown: "Chapter page body" });
	return { shelf, book, chapter, intro, details };
}

export interface Page {
	id: number;
	name: string;
	book_id: number;
	chapter_id: number | null;
	markdown: string;
	tags: { name: string; value: string }[];
}

export const listPages = async () => (await bs<{ data: Page[] }>("GET", "pages?count=500")).data.filter((p) => !(p as { draft?: boolean }).draft);
export const getPage = (id: number) => bs<Page>("GET", `pages/${id}`);
export const pageByName = async (name: string) => {
	const p = (await listPages()).find((x) => x.name === name);
	return p ? getPage(p.id) : undefined;
};
export const updatePage = (id: number, data: Record<string, unknown>) => bs("PUT", `pages/${id}`, data);

export const createShelf = (name: string, books: number[]) => bs<{ id: number }>("POST", "shelves", { name, books });
export const createBook = (name: string) => bs<{ id: number }>("POST", "books", { name });
export const createChapter = (bookId: number, name: string) => bs<{ id: number }>("POST", "chapters", { book_id: bookId, name });
export const createPage = (where: { book_id: number } | { chapter_id: number }, name: string, markdown: string) =>
	bs<{ id: number; slug: string; book_slug: string }>("POST", "pages", { ...where, name, markdown });
/** The anchor BookStack gave the first heading of a page (what its editor links to). */
export async function firstHeadingAnchor(pageId: number): Promise<string> {
	const html = (await bs<{ html: string }>("GET", `pages/${pageId}`)).html;
	return /id="(bkmrk-[^"]+)"/.exec(html)?.[1] ?? "";
}

/** a 1×1 PNG */
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");

/** a 2×1 PNG (another image than PNG) */
export const PNG2 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=",
	"base64",
);

/** The bytes BookStack holds for a gallery image. */
export async function imageData(id: number): Promise<Buffer> {
	const r = await fetch(`${BASE}/api/image-gallery/${id}/data`, { headers: { Authorization: AUTH } });
	if (!r.ok) throw new Error(`image ${id}: HTTP ${r.status}`);
	return Buffer.from(await r.arrayBuffer());
}

/** The images uploaded to a page. */
export const galleryOf = async (pageId: number) =>
	(await bs<{ data: { id: number; url: string }[] }>("GET", `image-gallery?filter[uploaded_to]=${pageId}`)).data;

/** Upload an image to a page's gallery, as BookStack's editor does. */
export async function uploadImage(pageId: number, name: string, bytes: Uint8Array = PNG): Promise<{ id: number; url: string }> {
	const form = new FormData();
	form.append("type", "gallery");
	form.append("uploaded_to", String(pageId));
	form.append("name", name);
	form.append("image", new Blob([Uint8Array.from(bytes)]), name); // (a copy on a plain ArrayBuffer, as Blob wants)
	const r = await fetch(`${BASE}/api/image-gallery`, { method: "POST", headers: { Authorization: AUTH }, body: form });
	if (!r.ok) throw new Error(`upload ${name}: HTTP ${r.status} ${(await r.text()).slice(0, 300)}`);
	return (await r.json()) as { id: number; url: string };
}
