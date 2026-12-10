/**
 * Refusal edge cases: each test is one concrete situation where BookStack refuses part of what
 * the sync does (role permissions or per-item restrictions). The sync must leave BookStack
 * exactly as it was (or as consistent as BookStack allows), keep the local data, not loop on
 * every background sync, and tell the truth in its report.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { BOOKSTACK_URL, Ctx, makeClient, makeCtx, roleClient, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const PNG1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const PNG2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=", "base64");

const admin = makeClient();
const EDITOR_ROLE = 2; // BookStack's default Editor role
const INTRO = "Shelf/Book A/Intro.md";
const INTRO_TEXT = "---\ntags:\n  - topic/getting_started\n---\n# Hello\n\nSome **text**.\n";
let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;

beforeAll(async () => {
	await waitForBookStack();
});
afterEach(async () => {
	vi.restoreAllMocks();
	await ctx?.cleanup();
});

async function setUp(role: string, targets = ["Shelf"]) {
	await wipeBookStack(admin);
	seed = await seedRemote(admin, "Shelf");
	ctx = await makeCtx(targets);
	ctx.api = roleClient(role);
	const r = await ctx.sync();
	expect(r.errors).toEqual([]);
}

/** Restrict what Editors may do on one item (everything else inherits). */
async function restrictEditors(type: "page" | "book" | "bookshelf", id: number, may: { update?: boolean; delete?: boolean; create?: boolean }) {
	await admin.request("PUT", `content-permissions/${type}/${id}`, {
		fallback_permissions: { inheriting: true },
		role_permissions: [{ role_id: EDITOR_ROLE, view: true, create: may.create ?? true, update: may.update ?? true, delete: may.delete ?? true }],
	});
}

const gallery = async (pageId: number) =>
	(await admin.request<{ data: { id: number; url: string }[] }>("GET", `image-gallery?filter[uploaded_to]=${pageId}`)).data;
const imageBytes = async (url: string) =>
	Buffer.from(await (await fetch(url.replace(/^https?:\/\/[^/]+/, BOOKSTACK_URL))).arrayBuffer());

describe("refusals never loop, never leave half-done changes", () => {
	it("shelving refused (noshelf): the book is not created and deleted again on every background sync", async () => {
		await setUp("noshelf");
		await ctx.vault.put("Shelf/New Book/P.md", "x");
		const r1 = await ctx.sync();
		expect(r1.refused.map((x) => x.op)).toEqual(["shelve-book"]);
		const create = vi.spyOn(ctx.api, "createBook");
		const del = vi.spyOn(ctx.api, "deleteBook");
		for (let i = 0; i < 3; i++) {
			const r = await ctx.sync();
			expect(r.errors).toEqual([]);
			expect(r.refused).toEqual([expect.objectContaining({ op: "shelve-book", held: true })]);
		}
		expect(create).not.toHaveBeenCalled();
		expect(del).not.toHaveBeenCalled();
		expect((await admin.listBooks()).map((b) => b.name)).toEqual(["Book A"]);
	});

	it("shelving AND removing the book refused (noshelfnodelete): the truth is reported, the book exists once, nothing goes into it", async () => {
		await setUp("noshelfnodelete");
		await ctx.vault.put("Shelf/New Book/P.md", "x");
		const r1 = await ctx.sync();
		expect(r1.refused).toEqual([expect.objectContaining({ op: "shelve-book", path: "Shelf/New Book" })]);
		expect(r1.refused[0].message).toMatch(/exists in BookStack outside any shelf/);
		expect(r1.notSynced).toEqual([{ path: "Shelf/New Book/P.md", reason: expect.stringMatching(/not on the shelf/) }]);
		await ctx.sync();
		ctx.retryRefused = true; // even "Sync now" never creates it twice
		const r3 = await ctx.sync();
		expect(r3.refused[0].message).toMatch(/outside any shelf/);
		expect((await admin.listBooks()).map((b) => b.name).sort()).toEqual(["Book A", "New Book"]);
		expect((await admin.listPages()).map((p) => p.name)).not.toContain("P");
	});

	it("page update refused while its image changed: the BookStack image is not replaced, new uploads are removed again", async () => {
		await wipeBookStack(admin);
		seed = await seedRemote(admin, "Shelf");
		ctx = await makeCtx(["Shelf"]);
		ctx.api = roleClient("editor");
		await ctx.sync();
		await ctx.vault.put("pic.png", PNG1);
		await ctx.vault.put(INTRO, "Picture: ![[pic.png]]\n");
		expect((await ctx.sync()).pushed).toBe(1);
		const [img] = await gallery(seed.p1.id);
		expect(await imageBytes(img.url)).toEqual(PNG1);
		const remoteBefore = (await admin.getPageContent(seed.p1.id)).markdown;

		await restrictEditors("page", seed.p1.id, { update: false });
		await ctx.vault.put("pic.png", PNG2); // changed image
		await ctx.vault.put("other.png", PNG2); // and a new one
		await ctx.vault.put(INTRO, "Picture: ![[pic.png]] and ![[other.png]]\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.refused.map((x) => x.op)).toEqual(["update"]);
		expect((await admin.getPageContent(seed.p1.id)).markdown).toBe(remoteBefore);
		const after = await gallery(seed.p1.id);
		expect(after.map((i) => i.id)).toEqual([img.id]); // the new upload was removed again
		expect(await imageBytes(img.url)).toEqual(PNG1); // not replaced
		// held: nothing is uploaded on background syncs either
		const upload = vi.spyOn(ctx.api, "uploadImage");
		expect((await ctx.sync()).refused).toEqual([expect.objectContaining({ op: "update", held: true })]);
		expect(upload).not.toHaveBeenCalled();
		// allowed again: everything goes through
		await restrictEditors("page", seed.p1.id, {});
		ctx.retryRefused = true;
		const r3 = await ctx.sync();
		expect(r3.refused).toEqual([]);
		expect(r3.pushed).toBe(1);
		expect(await imageBytes(img.url)).toEqual(PNG2);
		expect(await gallery(seed.p1.id)).toHaveLength(2);
	});

	it("new page created but its follow-up update refused (noupdate): stays pending, its uploads removed, no retry storm", async () => {
		await setUp("noupdate");
		await ctx.vault.put("pic.png", PNG1);
		await ctx.vault.put("Shelf/Book A/Pic.md", "Look: ![[pic.png]]\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.createdRemote).toBe(1);
		expect(r.refused.map((x) => x.op)).toEqual(["update"]);
		const page = (await admin.listPages()).find((p) => p.name === "Pic")!;
		expect(await gallery(page.id)).toEqual([]);
		const upload = vi.spyOn(ctx.api, "uploadImage");
		const r2 = await ctx.sync();
		expect(r2.refused).toEqual([expect.objectContaining({ op: "update", held: true })]);
		expect(upload).not.toHaveBeenCalled();
		expect(await ctx.vault.read("Shelf/Book A/Pic.md")).toBe("Look: ![[pic.png]]\n");
	});

	it("rename allowed but move refused (nodelete): the rename is not re-sent, only the move stays pending", async () => {
		await setUp("nodelete");
		await ctx.vault.rename(INTRO, "Shelf/Book A/Chapter 1/Intro 2.md");
		ctx.hint(INTRO, "Shelf/Book A/Chapter 1/Intro 2.md");
		const r1 = await ctx.sync();
		expect(r1.refused.map((x) => x.op)).toEqual(["move"]);
		const page = await admin.getPage(seed.p1.id);
		expect(page.name).toBe("Intro 2");
		expect(page.chapter_id ?? null).toBeNull();
		const update = vi.spyOn(ctx.api, "updatePage");
		const r2 = await ctx.sync();
		expect(r2.errors).toEqual([]);
		expect(r2.refused).toEqual([expect.objectContaining({ op: "move", held: true })]);
		expect(r2.renamedOrMoved).toBe(0);
		expect(update).not.toHaveBeenCalled();
		// the content still syncs at the new place
		await ctx.vault.put("Shelf/Book A/Chapter 1/Intro 2.md", "edited\n");
		expect((await ctx.sync()).pushed).toBe(1);
		expect((await admin.getPageContent(seed.p1.id)).markdown).toBe("edited");
	});

	it("moving a book to another shelf when the old shelf may not be edited: never left on both shelves", async () => {
		await wipeBookStack(admin);
		seed = await seedRemote(admin, "Shelf");
		const other = await admin.createShelf("Other");
		await restrictEditors("bookshelf", seed.shelf.id, { update: false });
		ctx = await makeCtx(["Shelf", "Other"]);
		ctx.api = roleClient("editor");
		await ctx.sync();
		await ctx.vault.rename("Shelf/Book A", "Other/Book A");
		ctx.hint("Shelf/Book A", "Other/Book A");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.refused.map((x) => [x.path, x.op])).toEqual([["Other/Book A", "move"]]);
		expect((await admin.getShelf(seed.shelf.id)).books.map((b) => b.name)).toEqual(["Book A"]);
		expect((await admin.getShelf(other.id)).books).toEqual([]);
		expect(await ctx.vault.exists("Other/Book A/Intro.md")).toBe(true); // local move kept
		expect((await ctx.sync()).refused).toEqual([expect.objectContaining({ op: "move", held: true })]);
	});

	it("conflict resolved as 'keep mine' but BookStack refuses it (viewer): asked once, not on every sync", async () => {
		await setUp("viewer");
		await ctx.vault.put(INTRO, "mine\n");
		await admin.updatePage(seed.p1.id, { markdown: "theirs" });
		ctx.resolution = "local";
		const r1 = await ctx.sync();
		expect(ctx.conflicts).toHaveLength(1);
		expect(r1.refused.map((x) => x.op)).toEqual(["update"]);
		const r2 = await ctx.sync();
		expect(ctx.conflicts).toHaveLength(1); // not asked again
		expect(r2.refused).toEqual([expect.objectContaining({ op: "update", held: true })]);
		expect(r2.conflicts).toBe(0);
		expect(await ctx.vault.read(INTRO)).toBe("mine\n");
		expect((await admin.getPageContent(seed.p1.id)).markdown).toBe("theirs");
	});

	it("a page moved into a folder BookStack refused to create (nocreate): its edits still sync", async () => {
		await setUp("nocreate");
		await ctx.vault.mkdir("Shelf/Book A/New Chapter");
		await ctx.vault.rename(INTRO, "Shelf/Book A/New Chapter/Intro.md");
		ctx.hint(INTRO, "Shelf/Book A/New Chapter/Intro.md");
		await ctx.vault.put("Shelf/Book A/New Chapter/Intro.md", "edited after moving\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.refused.map((x) => x.op)).toEqual(["create-chapter"]);
		expect(r.notSynced).toEqual([{ path: "Shelf/Book A/New Chapter/Intro.md", reason: expect.stringMatching(/content still syncs/) }]);
		expect((await admin.getPageContent(seed.p1.id)).markdown).toBe("edited after moving");
	});
});

describe("refusals are forgotten or follow the note", () => {
	it("a refused edit that the user reverts is no longer reported", async () => {
		await setUp("viewer");
		await ctx.vault.put(INTRO, "my edit\n");
		expect((await ctx.sync()).refused).toHaveLength(1);
		await ctx.vault.put(INTRO, INTRO_TEXT);
		const r = await ctx.sync();
		expect(r.refused).toEqual([]);
		expect(ctx.state().refusals.size).toBe(0);
	});

	it("a refused edit follows the note when it is renamed", async () => {
		await setUp("viewer");
		await ctx.vault.put(INTRO, "my edit\n");
		await ctx.sync();
		await ctx.vault.rename(INTRO, "Shelf/Book A/Intro 2.md");
		ctx.hint(INTRO, "Shelf/Book A/Intro 2.md");
		await ctx.sync();
		const st = ctx.state();
		expect(st.refusalsFor(INTRO)).toEqual([]);
		expect(st.refusalsFor("Shelf/Book A/Intro 2.md").map((x) => x.op).sort()).toEqual(["rename", "update"]);
	});

	it("a note deleted after a refusal leaves no stale refusal", async () => {
		await setUp("nocreate");
		await ctx.vault.put("Shelf/Book A/New.md", "x");
		await ctx.sync();
		expect(ctx.state().refusals.size).toBe(1);
		await ctx.vault.rm("Shelf/Book A/New.md");
		await ctx.sync();
		expect(ctx.state().refusals.size).toBe(0);
	});
});

describe("refused deletions", () => {
	it("push-only: a refused deletion says the page is still in BookStack (it is not restored)", async () => {
		await setUp("viewer");
		await ctx.vault.rm(INTRO);
		const r = await ctx.sync("push");
		expect(r.refused).toEqual([expect.objectContaining({ op: "delete", path: INTRO })]);
		expect(r.refused[0].message).toMatch(/still in BookStack/);
		expect(r.refused[0].message).not.toMatch(/restored/);
		expect(await ctx.vault.exists(INTRO)).toBe(false);
		expect((await admin.listPages()).some((p) => p.id === seed.p1.id)).toBe(true);
	});

	it("a deleted book folder that may not be deleted comes back whole in one sync (nodelete)", async () => {
		await setUp("nodelete");
		await ctx.vault.rm("Shelf/Book A");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.refused.map((x) => x.op)).toEqual(["delete"]);
		expect(await ctx.vault.read(INTRO)).toBe(INTRO_TEXT);
		expect(await ctx.vault.exists("Shelf/Book A/Chapter 1/Details.md")).toBe(true);
	});

	it("a shelf that may not be deleted: nothing is deleted, its books included (nodelete)", async () => {
		await setUp("nodelete");
		await ctx.vault.rm("Shelf");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.refused.map((x) => [x.path, x.op])).toEqual([["Shelf", "delete"]]);
		expect((await admin.listBooks()).map((b) => b.name)).toEqual(["Book A"]);
		expect((await admin.getShelf(seed.shelf.id)).books.map((b) => b.name)).toEqual(["Book A"]);
		expect(await ctx.vault.exists("Shelf/Book A/Chapter 1/Details.md")).toBe(true);
	});

	it("a shelf deleted, one of its books may not be: the shelf goes, that book stays and is reported", async () => {
		await setUp("editor");
		await restrictEditors("book", seed.book.id, { delete: false });
		await ctx.vault.rm("Shelf");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.refused.map((x) => [x.path, x.op])).toEqual([["Shelf/Book A", "delete"]]);
		expect(r.refused[0].message).toMatch(/outside any shelf/);
		expect(await admin.listShelves()).toEqual([]);
		expect((await admin.listBooks()).map((b) => b.name)).toEqual(["Book A"]);
	});
});
