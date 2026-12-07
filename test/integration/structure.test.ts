import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	ctx = await makeCtx(["Shelf"]);
	seed = await seedRemote(ctx.api, "Shelf");
	const r = await ctx.sync();
	expect(r.errors).toEqual([]);
});
afterEach(async () => {
	await ctx.cleanup();
});

async function expectStable() {
	const r = await ctx.sync();
	expect(r.errors).toEqual([]);
	expect(changes(r)).toBe(0);
}

describe("renames", () => {
	it("pushes a local page rename (Obsidian rename event)", async () => {
		await ctx.vault.rename("Shelf/Book A/Intro.md", "Shelf/Book A/Introduction.md");
		ctx.hint("Shelf/Book A/Intro.md", "Shelf/Book A/Introduction.md");
		const r = await ctx.sync();
		expect(r.renamedOrMoved).toBe(1);
		expect(r.createdRemote + r.deletedRemote).toBe(0);
		expect((await ctx.api.getPage(seed.p1.id)).name).toBe("Introduction");
		await expectStable();
	});

	it("pushes local book and chapter folder renames, keeping children linked", async () => {
		await ctx.vault.rename("Shelf/Book A/Chapter 1", "Shelf/Book A/Chapter One");
		ctx.hint("Shelf/Book A/Chapter 1", "Shelf/Book A/Chapter One");
		await ctx.vault.rename("Shelf/Book A", "Shelf/Book Alpha");
		ctx.hint("Shelf/Book A", "Shelf/Book Alpha");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.createdRemote + r.deletedRemote + r.createdLocal + r.deletedLocal).toBe(0);
		expect((await ctx.api.listBooks()).map((b) => b.name)).toEqual(["Book Alpha"]);
		expect((await ctx.api.listChapters()).map((c) => c.name)).toEqual(["Chapter One"]);
		expect(ctx.state().getByPath("Shelf/Book Alpha/Chapter One/Details.md")?.id).toBe(seed.p2.id);
		await expectStable();
	});

	it("pulls remote renames of pages, chapters and books", async () => {
		await ctx.api.updatePage(seed.p2.id, { name: "Details: v2?" });
		await ctx.api.updateChapter(seed.chapter.id, { name: "Chapter I" });
		await ctx.api.renameBook(seed.book.id, "Book B");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.tree()).toEqual([
			"Shelf/",
			"Shelf/Book B/",
			"Shelf/Book B/Chapter I/",
			"Shelf/Book B/Chapter I/Details_ v2_.md",
			"Shelf/Book B/Intro.md",
		]);
		// sanitized local name must NOT be pushed back as a rename
		await expectStable();
		expect((await ctx.api.getPage(seed.p2.id)).name).toBe("Details: v2?");
	});

	it("follows a remote shelf rename by renaming the target folder", async () => {
		await ctx.api.renameShelf(seed.shelf.id, "Shelf Renamed");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(ctx.renamedTargets).toEqual([["Shelf", "Shelf Renamed"]]);
		expect(await ctx.vault.exists("Shelf Renamed/Book A/Intro.md")).toBe(true);
		expect(await ctx.vault.exists("Shelf")).toBe(false);
		await expectStable();
	});

	it("handles a case-only rename", async () => {
		await ctx.api.updatePage(seed.p1.id, { name: "INTRO" });
		await ctx.sync();
		expect(await ctx.vault.tree()).toContain("Shelf/Book A/INTRO.md");
		await expectStable();
	});
});

describe("moves", () => {
	it("pushes a local page move into a chapter and into another book", async () => {
		await ctx.vault.rename("Shelf/Book A/Intro.md", "Shelf/Book A/Chapter 1/Intro.md");
		ctx.hint("Shelf/Book A/Intro.md", "Shelf/Book A/Chapter 1/Intro.md");
		let r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await ctx.api.getPage(seed.p1.id)).chapter_id).toBe(seed.chapter.id);
		await expectStable();

		// move into a brand new local book: the book is created first, then the page moved
		await ctx.vault.mkdir("Shelf/New Book");
		await ctx.vault.rename("Shelf/Book A/Chapter 1/Intro.md", "Shelf/New Book/Intro.md");
		ctx.hint("Shelf/Book A/Chapter 1/Intro.md", "Shelf/New Book/Intro.md");
		r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const newBook = (await ctx.api.listBooks()).find((b) => b.name === "New Book")!;
		const page = await ctx.api.getPage(seed.p1.id);
		expect(page.book_id).toBe(newBook.id);
		expect(page.chapter_id ?? null).toBeNull();
		expect((await ctx.api.listPages()).length).toBe(2); // moved, not duplicated
		await expectStable();
	});

	it("pulls remote page and chapter moves", async () => {
		const book2 = await ctx.api.createBook("Book Two");
		await ctx.api.addBookToShelf(seed.shelf.id, book2.id);
		await ctx.sync();
		await ctx.api.updatePage(seed.p1.id, { chapter_id: seed.chapter.id });
		await ctx.api.updateChapter(seed.chapter.id, { book_id: book2.id });
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.tree()).toEqual([
			"Shelf/",
			"Shelf/Book A/",
			"Shelf/Book Two/",
			"Shelf/Book Two/Chapter 1/",
			"Shelf/Book Two/Chapter 1/Details.md",
			"Shelf/Book Two/Chapter 1/Intro.md",
		]);
		await expectStable();
	});

	it("moves books between synced shelves in both directions", async () => {
		const other = await ctx.api.createShelf("Other");
		ctx.targets = ["Shelf", "Other"];
		await ctx.sync();
		expect(await ctx.vault.exists("Other")).toBe(true);

		await ctx.vault.rename("Shelf/Book A", "Other/Book A");
		ctx.hint("Shelf/Book A", "Other/Book A");
		let r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await ctx.api.getShelf(other.id)).books.map((b) => b.id)).toEqual([seed.book.id]);
		expect((await ctx.api.getShelf(seed.shelf.id)).books).toEqual([]);
		await expectStable();

		await ctx.api.setShelfBooks(other.id, []);
		await ctx.api.setShelfBooks(seed.shelf.id, [seed.book.id]);
		r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.exists("Shelf/Book A/Chapter 1/Details.md")).toBe(true);
		expect(await ctx.vault.exists("Other/Book A")).toBe(false);
		await expectStable();
	});

	it("detects moves done outside Obsidian (no rename event) without deleting anything", async () => {
		await ctx.vault.mkdir("Shelf/Book A/Chapter Moved");
		await ctx.vault.rename("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Chapter Moved/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(0);
		expect((await ctx.api.listChapters()).map((c) => [c.id, c.name])).toEqual([[seed.chapter.id, "Chapter Moved"]]);
		expect((await ctx.api.listPages()).length).toBe(2);
		await expectStable();
	});
});
