/**
 * Regression tests for issues found by an adversarial review of the engine.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookStackError } from "../../src/core/bookstack-api";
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
	expect((await ctx.sync()).errors).toEqual([]);
});
afterEach(async () => {
	await ctx.cleanup();
});

async function settle(max = 4) {
	for (let i = 0; i < max; i++) {
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		if (changes(r) === 0) return;
	}
	throw new Error("sync did not converge");
}

describe("review findings", () => {
	it("#1 moving pages into a new folder then deleting the old one keeps the pages", async () => {
		await ctx.vault.mkdir("Shelf/Book A/New chapter");
		await ctx.vault.rename("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/New chapter/Details.md");
		ctx.hint("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/New chapter/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		await settle();
		const pages = await ctx.api.listPages();
		expect(pages.map((p) => p.id).sort()).toEqual([seed.p1.id, seed.p2.id].sort());
		const chapters = await ctx.api.listChapters();
		expect(chapters.map((c) => c.name)).toEqual(["New chapter"]);
		expect(pages.find((p) => p.id === seed.p2.id)!.chapter_id).toBe(chapters[0].id);
		expect(await ctx.vault.exists("Shelf/Book A/New chapter/Details.md")).toBe(true);
	});

	it("#2 a remotely deleted book keeps local files the sync does not manage", async () => {
		await ctx.vault.put("Shelf/Book A/_attachments/radar.png", "PNG");
		await ctx.vault.put("Shelf/Book A/Chapter 1/Deep/too deep.md", "deep note");
		await ctx.sync();
		await ctx.api.deleteBook(seed.book.id);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.exists("Shelf/Book A/_attachments/radar.png")).toBe(true);
		expect(await ctx.vault.exists("Shelf/Book A/Chapter 1/Deep/too deep.md")).toBe(true);
		expect(await ctx.vault.exists("Shelf/Book A/Intro.md")).toBe(false); // synced notes trashed
		await settle();
		// the leftover folder holds no syncable note: it must not come back as a book
		expect(await ctx.api.listBooks()).toEqual([]);
	});

	it("#3/#8 deleting a shelf folder always asks, and spares books now elsewhere", async () => {
		const keep = await ctx.api.createBook("Also elsewhere");
		await ctx.api.addBookToShelf(seed.shelf.id, keep.id);
		await ctx.sync();
		const other = await ctx.api.createShelf("Unsynced shelf");
		await ctx.api.setShelfBooks(other.id, [keep.id]);
		await ctx.api.addBookToShelf(seed.shelf.id, keep.id);

		await ctx.vault.rm("Shelf");
		ctx.confirm = false;
		let r = await ctx.sync();
		expect(ctx.deletionPrompts).toHaveLength(1); // even though below the threshold
		expect(r.deletedRemote).toBe(0);

		ctx.confirm = true;
		r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await ctx.api.listShelves()).map((s) => s.name)).toEqual(["Unsynced shelf"]);
		expect((await ctx.api.listBooks()).map((b) => b.name)).toEqual(["Also elsewhere"]);
	});

	it("#4 an edit saved while its previous version is being pushed is not lost", async () => {
		const path = "Shelf/Book A/Intro.md";
		const update = ctx.api.updatePage.bind(ctx.api);
		let once = true;
		ctx.api.updatePage = async (...args: Parameters<typeof update>) => {
			const res = await update(...args);
			if (once) {
				once = false;
				await ctx.vault.put(path, "typed while the push was in flight\n"); // autosave mid-request
			}
			return res;
		};
		await ctx.vault.put(path, "first edit\n");
		await ctx.sync();
		await ctx.sync();
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe("typed while the push was in flight");
		// and a later remote edit is a conflict, not a silent overwrite
		await ctx.vault.put(path, "local again\n");
		await ctx.api.updatePage(seed.p1.id, { markdown: "remote again" });
		ctx.resolution = "skip";
		await ctx.sync();
		expect(await ctx.vault.read(path)).toBe("local again\n");
	});

	it("#5 one-way modes never write against the sync direction: the mirrored side wins, nothing asked", async () => {
		const path = "Shelf/Book A/Chapter 1/Details.md";
		await ctx.vault.put(path, "local edit\n");
		await ctx.api.updatePage(seed.p2.id, { markdown: "remote edit" });
		ctx.resolution = "local"; // never asked
		await ctx.sync("pull");
		expect((await ctx.api.getPageContent(seed.p2.id)).markdown).toBe("remote edit"); // nothing sent
		expect(await ctx.vault.read(path)).toBe("remote edit\n"); // the vault mirrors BookStack

		await ctx.vault.put(path, "local edit 2\n");
		await ctx.api.updatePage(seed.p2.id, { markdown: "remote edit 2" });
		ctx.resolution = "remote"; // never asked
		await ctx.sync("push");
		expect(await ctx.vault.read(path)).toBe("local edit 2\n"); // nothing downloaded
		expect((await ctx.api.getPageContent(seed.p2.id)).markdown).toBe("local edit 2"); // BookStack mirrors the vault
		expect(ctx.conflicts).toEqual([]);
	});

	it("#6 another shelf renamed to a synced folder's name cannot take it over", async () => {
		// a shelf with a LOWER id than the synced one
		await wipeBookStack(ctx.api);
		await ctx.cleanup();
		ctx = await makeCtx(["Docs"]);
		const older = await ctx.api.createShelf("Older");
		const s = await seedRemote(ctx.api, "Docs");
		await ctx.sync();
		await ctx.api.renameShelf(older.id, "Docs");
		await ctx.vault.put("Docs/Book A/Intro.md", "still syncing\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.pushed).toBe(1);
		expect((await ctx.api.getPageContent(s.p1.id)).markdown).toBe("still syncing");
	});

	it("#7 a failure while shelving a new book leaves no invisible duplicate", async () => {
		const add = ctx.api.addBookToShelf.bind(ctx.api);
		let fail = true;
		ctx.api.addBookToShelf = async (shelfId: number, bookId: number) => {
			if (fail) {
				fail = false;
				throw new BookStackError("server", "simulated outage", 500);
			}
			return add(shelfId, bookId);
		};
		await ctx.vault.put("Shelf/New Book/Note.md", "x");
		const r1 = await ctx.sync();
		expect(r1.errors).toHaveLength(1);
		await settle();
		expect((await ctx.api.listBooks()).filter((b) => b.name === "New Book")).toHaveLength(1);
		const shelf = await ctx.api.getShelf(seed.shelf.id);
		expect(shelf.books.map((b) => b.name).sort()).toEqual(["Book A", "New Book"]);
		expect((await ctx.api.listPages()).filter((p) => p.name === "Note")).toHaveLength(1);
	});

	it("#9a a case-only shelf rename is applied to the folder", async () => {
		await ctx.api.renameShelf(seed.shelf.id, "SHELF");
		await settle();
		expect(ctx.renamedTargets).toEqual([["Shelf", "SHELF"]]);
		expect(await ctx.vault.exists("SHELF/Book A/Intro.md")).toBe(true);
	});

	it("#9b a remote rename + a local edit is not a conflict", async () => {
		await ctx.api.updatePage(seed.p1.id, { name: "Intro renamed" });
		await ctx.vault.put("Shelf/Book A/Intro.md", "local edit\n");
		ctx.resolution = "skip";
		await settle();
		expect(ctx.conflicts).toEqual([]);
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe("local edit");
		expect(await ctx.vault.exists("Shelf/Book A/Intro renamed.md")).toBe(true);
	});

	it("#9c an interrupted first-sync decision is asked again, not reversed", async () => {
		ctx.saved = null; // forget links: everything is paired again
		await ctx.vault.put("Shelf/Book A/Intro.md", "local differs\n");
		ctx.resolution = async () => {
			// the user keeps typing while the dialog is open → the download must bail
			await ctx.vault.put("Shelf/Book A/Intro.md", "typed during dialog\n");
			return "remote" as const;
		};
		await ctx.sync();
		const remoteBefore = (await ctx.api.getPageContent(seed.p1.id)).markdown;
		ctx.resolution = "skip";
		await ctx.sync();
		expect(ctx.conflicts.length).toBe(2); // asked again
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe(remoteBefore);
	});
});

describe("attachment folders", () => {
	it("folders without notes never become books or chapters; ignored patterns are skipped", async () => {
		await ctx.vault.put("Shelf/_attachments/a.png", "PNG");
		await ctx.vault.put("Shelf/Book A/assets/b.png", "PNG");
		await ctx.vault.put("Shelf/Book A/Drawing.excalidraw.md", "{json}");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(changes(r)).toBe(0);
		expect(r.warnings).toEqual([]);
		expect((await ctx.api.listBooks()).map((b) => b.name)).toEqual(["Book A"]);
		expect((await ctx.api.listChapters()).map((c) => c.name)).toEqual(["Chapter 1"]);
	});
});
