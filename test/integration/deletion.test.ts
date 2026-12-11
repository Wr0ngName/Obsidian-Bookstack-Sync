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
	await ctx.sync();
});
afterEach(async () => {
	await ctx.cleanup();
});

describe("deletions", () => {
	it("propagates a local page deletion", async () => {
		await ctx.vault.rm("Shelf/Book A/Intro.md");
		const r = await ctx.sync();
		expect(r.deletedRemote).toBe(1);
		expect((await ctx.api.listPages()).map((p) => p.id)).toEqual([seed.p2.id]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("propagates a local chapter folder deletion as one remote delete", async () => {
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(1);
		expect(await ctx.api.listChapters()).toEqual([]);
		expect((await ctx.api.listPages()).map((p) => p.id)).toEqual([seed.p1.id]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("propagates a remote deletion to the local trash", async () => {
		await ctx.api.deletePage(seed.p1.id);
		const r = await ctx.sync();
		expect(r.deletedLocal).toBe(1);
		expect(await ctx.vault.exists("Shelf/Book A/Intro.md")).toBe(false);
		expect(await ctx.vault.exists(".trash")).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("re-uploads a note deleted remotely but edited locally", async () => {
		await ctx.api.deletePage(seed.p1.id);
		await ctx.vault.put("Shelf/Book A/Intro.md", "precious local edit\n");
		const r = await ctx.sync();
		expect(r.deletedLocal).toBe(0);
		expect(r.createdRemote).toBe(1);
		const page = (await ctx.api.listPages()).find((p) => p.name === "Intro")!;
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe("precious local edit");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("restores a note deleted locally but edited remotely", async () => {
		await ctx.api.updatePage(seed.p2.id, { markdown: "precious remote edit" });
		await ctx.vault.rm("Shelf/Book A/Chapter 1/Details.md");
		const r = await ctx.sync();
		expect(r.deletedRemote).toBe(0);
		expect(await ctx.vault.read("Shelf/Book A/Chapter 1/Details.md")).toBe("precious remote edit\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("keeps a remotely deleted book folder that contains a new local note", async () => {
		await ctx.vault.put("Shelf/Book A/Brand new.md", "new\n");
		await ctx.api.deleteBook(seed.book.id);
		const r = await ctx.sync();
		expect(r.deletedLocal).toBe(0);
		expect(r.errors).toEqual([]);
		// book recreated remotely with all its local content
		const books = await ctx.api.listBooks();
		expect(books.map((b) => b.name)).toEqual(["Book A"]);
		expect((await ctx.api.listPages()).map((p) => p.name).sort()).toEqual(["Brand new", "Details", "Intro"]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("guards against mass deletion and does nothing when not confirmed", async () => {
		ctx.guard = 2;
		ctx.confirm = false;
		await ctx.vault.rm("Shelf/Book A");
		let r = await ctx.sync();
		expect(ctx.deletionPrompts).toHaveLength(1);
		expect(ctx.deletionPrompts[0].total).toBe(4); // book, chapter, 2 pages
		expect(r.deletedRemote).toBe(0);
		expect(r.skippedDeletions).toBe(4);
		expect((await ctx.api.listPages()).length).toBe(2);
		expect(r.createdRemote).toBe(0);

		ctx.confirm = true;
		r = await ctx.sync();
		expect(r.deletedRemote).toBe(1);
		expect(await ctx.api.listBooks()).toEqual([]);
		expect(await ctx.api.listPages()).toEqual([]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("deleting the shelf folder deletes the shelf and its books remotely", async () => {
		await ctx.vault.rm("Shelf");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.api.listShelves()).toEqual([]);
		expect(await ctx.api.listBooks()).toEqual([]);
		// gone on both sides: no longer selected (reported, so the plugin drops it from its settings)
		expect(r.goneTargets).toEqual(["Shelf"]);
	});

	it("a shelf deleted in BookStack (and so locally) leaves the selection; one that still exists on either side stays", async () => {
		await ctx.api.deleteShelf(seed.shelf.id);
		for (const b of await ctx.api.listBooks()) await ctx.api.deleteBook(b.id);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.exists("Shelf")).toBe(false);
		expect(r.goneTargets).toEqual(["Shelf"]);
	});

	it("a selected shelf that exists on one side only stays selected; one gone from both (an earlier version left it) is reported", async () => {
		ctx.targets = ["Shelf", "Only here", "Long gone"];
		await ctx.vault.mkdir("Only here");
		const r = await ctx.sync();
		expect(r.goneTargets).toEqual(["Long gone"]);
	});

	it("never deletes anything when a target is deselected", async () => {
		ctx.targets = [];
		let r = await ctx.sync();
		expect(changes(r)).toBe(0);
		ctx.targets = ["Elsewhere"];
		r = await ctx.sync();
		expect(changes(r)).toBe(0);
		expect((await ctx.api.listPages()).length).toBe(2);
		expect(await ctx.vault.exists("Shelf/Book A/Intro.md")).toBe(true);
	});

	it("leaves a book removed from the shelf in BookStack alone (out of scope, not deleted)", async () => {
		await ctx.api.setShelfBooks(seed.shelf.id, []);
		const r = await ctx.sync();
		expect(r.deletedLocal).toBe(0);
		expect(r.createdRemote).toBe(0);
		expect(r.warnings.join("\n")).toMatch(/no longer in a synced shelf/);
		expect(await ctx.vault.exists("Shelf/Book A/Intro.md")).toBe(true);
		expect((await ctx.api.listBooks()).length).toBe(1);
	});
});
