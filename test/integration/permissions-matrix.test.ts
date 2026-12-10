/**
 * Every sync action for every kind of BookStack user. Content is seeded by an admin; the
 * sync runs with the user's own token. For each action the user may do, it must happen;
 * for each it may not, BookStack's refusal must never abort the sync, never lose local
 * data, never leave half-done items in BookStack, and must be reported.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, roleClient, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

type Role = "admin" | "editor" | "viewer" | "noshelf" | "nodelete" | "nocreate" | "noupdate" | "noshelfnodelete";
const ROLES: Role[] = ["admin", "editor", "viewer", "noshelf", "nodelete", "nocreate", "noupdate", "noshelfnodelete"];

/** What each test user may do (BookStack defaults for Editor/Viewer; restricted variants). */
const CAN: Record<Role, { update: boolean; createPage: boolean; createShelvedBook: boolean; deletePage: boolean; movePage: boolean }> = {
	admin: { update: true, createPage: true, createShelvedBook: true, deletePage: true, movePage: true },
	editor: { update: true, createPage: true, createShelvedBook: true, deletePage: true, movePage: true },
	viewer: { update: false, createPage: false, createShelvedBook: false, deletePage: false, movePage: false },
	noshelf: { update: true, createPage: true, createShelvedBook: false, deletePage: true, movePage: true },
	nodelete: { update: true, createPage: true, createShelvedBook: true, deletePage: false, movePage: false },
	nocreate: { update: true, createPage: false, createShelvedBook: false, deletePage: true, movePage: false },
	noupdate: { update: false, createPage: true, createShelvedBook: false, deletePage: true, movePage: false },
	noshelfnodelete: { update: true, createPage: true, createShelvedBook: false, deletePage: false, movePage: false },
};

const admin = makeClient();
let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;

beforeAll(async () => {
	await waitForBookStack();
});
afterEach(async () => {
	await ctx?.cleanup();
});

async function setUp(role: Role) {
	await wipeBookStack(admin);
	seed = await seedRemote(admin, "Shelf");
	ctx = await makeCtx(["Shelf"]);
	ctx.api = roleClient(role);
	const r = await ctx.sync();
	expect(r.errors).toEqual([]);
	expect(await ctx.vault.exists("Shelf/Book A/Intro.md")).toBe(true);
}

const INTRO = "Shelf/Book A/Intro.md";

describe.each(ROLES)("as %s", (role) => {
	const can = CAN[role];
	beforeEach(async () => {
		await setUp(role);
	});

	it("pulls everything it can see and a second sync changes nothing", async () => {
		expect(await ctx.vault.tree()).toContain("Shelf/Book A/Chapter 1/Details.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(changes(r)).toBe(0);
	});

	it("local edit of a page", async () => {
		await ctx.vault.put(INTRO, "edited locally\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const remote = (await admin.getPageContent(seed.p1.id)).markdown;
		if (can.update) {
			expect(r.pushed).toBe(1);
			expect(remote).toBe("edited locally");
		} else {
			expect(r.refused.map((x) => x.op)).toEqual(["update"]);
			expect(remote).toBe("# Hello\n\nSome **text**.");
			expect(await ctx.vault.read(INTRO)).toBe("edited locally\n"); // kept
			// background: not retried (held); manual: retried
			const r2 = await ctx.sync();
			expect(r2.errors).toEqual([]);
			expect(r2.refused).toEqual([expect.objectContaining({ op: "update", held: true })]);
			ctx.retryRefused = true;
			const r3 = await ctx.sync();
			expect(r3.refused).toEqual([expect.objectContaining({ op: "update" })]);
			expect(r3.refused[0].held).toBeUndefined();
		}
	});

	it("new page in an existing book", async () => {
		await ctx.vault.put("Shelf/Book A/New.md", "new note");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const names = (await admin.listPages()).map((p) => p.name);
		if (can.createPage) {
			expect(r.createdRemote).toBe(1);
			expect(names).toContain("New");
		} else {
			expect(r.refused.map((x) => x.op)).toEqual(["create-page"]);
			expect(names).not.toContain("New");
			expect(await ctx.vault.read("Shelf/Book A/New.md")).toBe("new note");
			expect(ctx.state().getByPath("Shelf/Book A/New.md")).toBeUndefined();
			expect((await ctx.sync()).refused[0].held).toBe(true); // no retry storm
		}
	});

	it("new book folder with a page in a synced shelf", async () => {
		await ctx.vault.put("Shelf/New Book/P.md", "page in a new book");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const books = await admin.listBooks();
		const shelfBooks = (await admin.getShelf(seed.shelf.id)).books.map((b) => b.name);
		if (can.createShelvedBook) {
			expect(shelfBooks).toContain("New Book");
			expect((await admin.listPages()).map((p) => p.name)).toContain("P");
			} else if (role === "noshelfnodelete") {
				// may neither shelve it nor remove it again: it exists once, outside the shelf, and the
				// report says exactly that
				expect(books.map((b) => b.name).sort()).toEqual(["Book A", "New Book"]);
				expect(shelfBooks).toEqual(["Book A"]);
				expect(r.refused.map((x) => x.op)).toEqual(["shelve-book"]);
				expect(r.refused[0].message).toMatch(/outside any shelf/);
				expect((await admin.listPages()).map((p) => p.name)).not.toContain("P");
				await ctx.sync();
				expect((await admin.listBooks()).filter((b) => b.name === "New Book")).toHaveLength(1);
		} else {
			// refused at creation or at shelving: NOTHING may be left in BookStack
			expect(books.map((b) => b.name)).toEqual(["Book A"]);
			expect(r.refused.map((x) => x.op)).toEqual([role === "nocreate" || role === "viewer" ? "create-book" : "shelve-book"]);
			expect(r.notSynced.map((x) => x.path)).toEqual(["Shelf/New Book/P.md"]);
			expect(await ctx.vault.read("Shelf/New Book/P.md")).toBe("page in a new book");
			const r2 = await ctx.sync();
			expect(r2.errors).toEqual([]);
			expect((await admin.listBooks()).map((b) => b.name)).toEqual(["Book A"]); // no duplicates over time
		}
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("local deletion of a page", async () => {
		await ctx.vault.rm(INTRO);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const exists = (await admin.listPages()).some((p) => p.id === seed.p1.id);
		if (can.deletePage) {
			expect(exists).toBe(false);
		} else {
			expect(exists).toBe(true);
			expect(r.refused.map((x) => x.op)).toEqual(["delete"]);
			// restored, linked again, stable
			expect(await ctx.vault.read(INTRO)).toBe("---\ntags:\n  - topic/getting_started\n---\n# Hello\n\nSome **text**.\n");
		}
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("local move of a page into a chapter, then an edit at the new place", async () => {
		await ctx.vault.rename(INTRO, "Shelf/Book A/Chapter 1/Intro.md");
		ctx.hint(INTRO, "Shelf/Book A/Chapter 1/Intro.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const page = await admin.getPage(seed.p1.id);
		if (can.movePage) {
			expect(page.chapter_id).toBe(seed.chapter.id);
		} else {
			expect(page.chapter_id ?? null).toBeNull();
			expect(r.refused.map((x) => x.op)).toContain("move");
			expect(await ctx.vault.exists("Shelf/Book A/Chapter 1/Intro.md")).toBe(true); // stays where moved
		}
		await ctx.vault.put("Shelf/Book A/Chapter 1/Intro.md", "edited after the move\n");
		const r2 = await ctx.sync();
		expect(r2.errors).toEqual([]);
		const md = (await admin.getPageContent(seed.p1.id)).markdown;
		expect(md === "edited after the move").toBe(can.update);
	});

	it("local rename of a page", async () => {
		await ctx.vault.rename(INTRO, "Shelf/Book A/Intro renamed.md");
		ctx.hint(INTRO, "Shelf/Book A/Intro renamed.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const name = (await admin.getPage(seed.p1.id)).name;
		if (can.update) expect(name).toBe("Intro renamed");
		else {
			expect(name).toBe("Intro");
			expect(r.refused.map((x) => x.op)).toEqual(["rename"]);
			expect(await ctx.vault.exists("Shelf/Book A/Intro renamed.md")).toBe(true);
		}
	});

	it("BookStack-side edits are pulled", async () => {
		await admin.updatePage(seed.p2.id, { markdown: "edited in BookStack" });
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.pulled).toBe(1);
		expect(await ctx.vault.read("Shelf/Book A/Chapter 1/Details.md")).toBe("edited in BookStack\n");
	});
});

describe("read-only user in pull mode (the guest use case)", () => {
	it("mirrors BookStack, never tries to write, never reports refusals", async () => {
		await setUp("viewer");
		await ctx.vault.put(INTRO, "local scribble\n");
		await ctx.vault.put("Shelf/Book A/Mine.md", "local only");
		await ctx.vault.rm("Shelf/Book A/Chapter 1/Details.md");
		const r = await ctx.sync("pull");
		expect(r.errors).toEqual([]);
		expect(r.refused).toEqual([]);
		expect(await ctx.vault.exists("Shelf/Book A/Chapter 1/Details.md")).toBe(true); // mirrored back
		await admin.updatePage(seed.p2.id, { markdown: "new in BookStack" });
		const r2 = await ctx.sync("pull");
		expect(r2.pulled).toBe(1);
		expect(r2.refused).toEqual([]);
	});
});

describe("item-level restrictions (BookStack per-book permissions)", () => {
	it("an editor locked out of one book can still sync the others", async () => {
		await wipeBookStack(admin);
		seed = await seedRemote(admin, "Shelf");
		const bookB = await admin.createBook("Book B");
		await admin.addBookToShelf(seed.shelf.id, bookB.id);
		await admin.createPage({ book_id: bookB.id }, "Open page", "open", []);
		// Book A: editors may only view
		await admin.request("PUT", `content-permissions/book/${seed.book.id}`, {
			fallback_permissions: { inheriting: true },
			role_permissions: [{ role_id: 2, view: true, create: false, update: false, delete: false }],
		});
		ctx = await makeCtx(["Shelf"]);
		ctx.api = roleClient("editor");
		await ctx.sync();
		await ctx.vault.put(INTRO, "edit in locked book\n");
		await ctx.vault.put("Shelf/Book B/Open page.md", "edit in open book\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.refused.map((x) => [x.path, x.op])).toEqual([[INTRO, "update"]]);
		expect(r.pushed).toBe(1);
		const open = (await admin.listPages()).find((p) => p.name === "Open page")!;
		expect((await admin.getPageContent(open.id)).markdown).toBe("edit in open book");
	});
});
