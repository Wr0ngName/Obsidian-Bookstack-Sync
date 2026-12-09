/**
 * Emptying a folder (moving its notes out) and deleting it, in one go: the moves must reach
 * BookStack first, then the emptied chapter/book is deleted — in the same sync. Whatever could
 * not be moved out must never be deleted with its container.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, roleClient, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const admin = makeClient();
let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(admin);
	seed = await seedRemote(admin, "Shelf");
	ctx = await makeCtx(["Shelf"]);
	await ctx.sync();
});
afterEach(async () => {
	await ctx.cleanup();
});

async function move(from: string, to: string) {
	await ctx.vault.rename(from, to);
	ctx.hint(from, to);
}

describe("emptied and deleted folders", () => {
	it("pages moved up one level and the chapter deleted before the next sync: both done in that one sync", async () => {
		await move("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings).toEqual([]);
		expect(r.renamedOrMoved).toBe(1);
		expect(r.deletedRemote).toBe(1);
		expect(await admin.listChapters()).toEqual([]);
		const page = await admin.getPage(seed.p2.id);
		expect(page.chapter_id ?? null).toBeNull();
		expect((await admin.getPageContent(seed.p2.id)).markdown).toBe("Chapter page body");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("one page moved out, the other deleted with the chapter: the moved one survives, the other goes", async () => {
		const other = await admin.createPage({ chapter_id: seed.chapter.id }, "Scrap", "scrap", []);
		await ctx.sync();
		await move("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await admin.listChapters()).toEqual([]);
		const ids = (await admin.listPages()).map((p) => p.id);
		expect(ids).toContain(seed.p2.id);
		expect(ids).not.toContain(other.id);
	});

	it("pages moved into a NEW chapter and the old one deleted: the new chapter is created, then the old one deleted", async () => {
		await ctx.vault.mkdir("Shelf/Book A/Chapter 2");
		await move("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Chapter 2/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const chapters = await admin.listChapters();
		expect(chapters.map((c) => c.name)).toEqual(["Chapter 2"]);
		expect((await admin.getPage(seed.p2.id)).chapter_id).toBe(chapters[0].id);
	});

	it("a chapter moved to another book and the old book deleted: the book goes, the chapter and its page survive", async () => {
		const bookB = await admin.createBook("Book B");
		await admin.addBookToShelf(seed.shelf.id, bookB.id);
		await ctx.sync();
		await move("Shelf/Book A/Chapter 1", "Shelf/Book B/Chapter 1");
		await move("Shelf/Book A/Intro.md", "Shelf/Book B/Intro.md");
		await ctx.vault.rm("Shelf/Book A");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await admin.listBooks()).map((b) => b.name)).toEqual(["Book B"]);
		expect((await admin.getPage(seed.p2.id)).book_id).toBe(bookB.id);
		expect((await admin.getPage(seed.p1.id)).book_id).toBe(bookB.id);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("the move is refused by BookStack (nodelete): the chapter is NOT deleted, the page is never lost", async () => {
		ctx.api = roleClient("nodelete");
		await move("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		for (let i = 0; i < 2; i++) {
			const r = await ctx.sync();
			expect(r.errors).toEqual([]);
			expect(r.deletedRemote).toBe(0);
			expect((await admin.listChapters()).map((c) => c.name)).toEqual(["Chapter 1"]);
			expect((await admin.getPageContent(seed.p2.id)).markdown).toBe("Chapter page body");
		}
		expect(await ctx.vault.exists("Shelf/Book A/Details.md")).toBe(true);
	});
});
