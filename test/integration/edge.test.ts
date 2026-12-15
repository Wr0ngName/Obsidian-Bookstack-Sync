import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

let ctx: Ctx;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	ctx = await makeCtx(["Shelf"]);
});
afterEach(async () => {
	await ctx.cleanup();
});

describe("names", () => {
	it("disambiguates duplicate and case-colliding remote names and stays stable", async () => {
		const { book } = await seedRemote(ctx.api, "Shelf");
		await ctx.api.createPage({ book_id: book.id }, "Intro", "second intro", []);
		await ctx.api.createPage({ book_id: book.id }, "INTRO", "third intro", []);
		await ctx.api.createPage({ book_id: book.id }, "a/b: c*d?", "weird", []);
		await ctx.api.createPage({ book_id: book.id }, ".hidden", "dot", []);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const tree = await ctx.vault.tree();
		expect(tree.filter((p) => /intro/i.test(p))).toHaveLength(3);
		expect(tree).toContain("Shelf/Book A/a_b_ c_d_.md");
		expect(tree).toContain("Shelf/Book A/_hidden.md");
		const r2 = await ctx.sync();
		expect(changes(r2)).toBe(0);
		// remote names untouched
		expect((await ctx.api.listPages()).map((p) => p.name).sort()).toEqual(
			[".hidden", "Details", "INTRO", "Intro", "Intro", "a/b: c*d?"].sort(),
		);
	});

	it("truncates over-long names instead of failing", async () => {
		const long = "N".repeat(180);
		await ctx.vault.put(`Shelf/Book/${long}.md`, "x");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await ctx.api.listPages())[0].name).toBe(long);
	});
});

describe("unsupported layouts", () => {
	it("ignores notes directly in a shelf and folders below chapters, with warnings", async () => {
		await ctx.vault.put("Shelf/Loose note.md", "x");
		await ctx.vault.put("Shelf/Book/Chapter/Too deep/Note.md", "x");
		await ctx.vault.put("Shelf/Book/Ok.md", "ok");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/Loose note\.md: notes must be at Shelf\/Book/);
		expect(r.warnings.join("\n")).toMatch(/Too deep\/Note\.md: notes must be at Shelf\/Book/);
		expect((await ctx.api.listPages()).map((p) => p.name)).toEqual(["Ok"]);
		// "Chapter" only holds an unsupported note: not a chapter
		expect(await ctx.api.listChapters()).toEqual([]);
	});
});

describe("recovery", () => {
	it("re-pairs everything by path after losing the state file (no duplicates, no deletions)", async () => {
		await ctx.vault.put("Shelf/Book/One.md", "one #tag");
		await ctx.vault.put("Shelf/Book/Chap/Two.md", "two");
		await ctx.sync();
		ctx.saved = null; // state lost / plugin reinstalled
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.createdRemote + r.createdLocal + r.deletedLocal + r.deletedRemote).toBe(0);
		expect(r.linked).toBe(5);
		expect((await ctx.api.listPages()).length).toBe(2);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("asks when first pairing finds different content on both sides", async () => {
		const { p1 } = await seedRemote(ctx.api, "Shelf");
		await ctx.vault.put("Shelf/Book A/Intro.md", "local intro");
		ctx.resolution = (c) => (c.reason === "first-sync" ? "local" : "skip");
		const r = await ctx.sync();
		expect(ctx.conflicts.map((c) => [c.path, c.reason])).toEqual([["Shelf/Book A/Intro.md", "first-sync"]]);
		expect(r.errors).toEqual([]);
		expect((await ctx.api.getPageContent(p1.id)).markdown).toBe("local intro");
		expect((await ctx.api.listPages()).length).toBe(2);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("skipping a first-sync conflict creates no duplicate and asks again next time", async () => {
		await seedRemote(ctx.api, "Shelf");
		await ctx.vault.put("Shelf/Book A/Intro.md", "local intro");
		ctx.resolution = "skip";
		await ctx.sync();
		await ctx.sync();
		expect(ctx.conflicts).toHaveLength(2);
		expect((await ctx.api.listPages()).length).toBe(2);
		expect(await ctx.vault.read("Shelf/Book A/Intro.md")).toBe("local intro");
	});
});

describe("migration from the v1 database", () => {
	/** Build the DB the v1 plugin would have written for the current vault/remote. */
	async function v1Db(lastSynced: Date) {
		const shelves = await ctx.api.listShelves();
		const books = await ctx.api.listBooks();
		const chapters = await ctx.api.listChapters();
		const pages = await ctx.api.listPages();
		const shelf = shelves[0];
		const remote = [
			{ type: "bookshelf", id: shelf.id, name: shelf.name, lastModified: "x" },
			...books.map((b) => ({ type: "book", id: b.id, name: b.name, shelfId: shelf.id, lastModified: "x" })),
			...chapters.map((c) => ({ type: "chapter", id: c.id, name: c.name, bookId: c.book_id, shelfId: shelf.id, lastModified: "x" })),
			...pages.map((p) => ({
				type: "page",
				id: p.id,
				name: p.name,
				bookId: p.book_id,
				chapterId: p.chapter_id ?? undefined,
				lastModified: "x",
			})),
		];
		const pathOf = (r: (typeof remote)[number]): string => {
			const b = books.find((x) => x.id === (r.type === "book" ? r.id : (r as { bookId?: number }).bookId));
			const c = chapters.find((x) => x.id === (r.type === "chapter" ? r.id : (r as { chapterId?: number }).chapterId));
			const parts = [shelf.name];
			if (r.type !== "bookshelf") parts.push(b!.name);
			if (r.type === "chapter" || (r.type === "page" && c)) parts.push(c!.name);
			if (r.type === "page") parts.push(r.name + ".md");
			return parts.join("/");
		};
		// v1 wrote Date.toString() with a localised zone name
		const stamp = lastSynced.toString().replace(/\(.*\)$/, "(heure d’été d’Europe centrale)");
		return {
			local: remote.map((r) => ({ path: pathOf(r), lastSynced: stamp, lastModified: stamp })),
			remote,
			mapping: [
				...remote.map((r) => ({ type: r.type, id: r.id, path: pathOf(r) })),
				// v1 corruption: dangling and duplicate mappings
				{ type: "page", id: 999999, path: "Shelf/Book A/Ghost.md" },
				{ type: "page", id: remote[remote.length - 1].id, path: "Shelf/Book A/Dupe.md" },
			],
			trashed: [],
		};
	}

	it("migrates without any transfer when nothing changed since the v1 sync", async () => {
		await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		const before = await ctx.vault.tree();
		ctx.saved = JSON.stringify(await v1Db(new Date(Date.now() + 5000)));
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(changes(r)).toBe(0);
		expect(await ctx.vault.tree()).toEqual(before);
		expect(ctx.state().size).toBe(5); // shelf, book, chapter, 2 pages
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("pushes local edits and pulls remote edits made after the v1 sync", async () => {
		const { p1, p2 } = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		// v1 "last synced" well after the seed, edits well after that (v1 had 1s resolution, 2s tolerance)
		await sleep(3000);
		const v1 = await v1Db(new Date());
		await sleep(3500);
		ctx.saved = JSON.stringify(v1);
		await ctx.vault.put("Shelf/Book A/Intro.md", "edited after v1 sync\n");
		await ctx.api.updatePage(p2.id, { markdown: "remote edit after v1 sync" });
		const r = await ctx.sync();
		expect(ctx.conflicts).toEqual([]);
		expect(r.errors).toEqual([]);
		expect((await ctx.api.getPageContent(p1.id)).markdown).toBe("edited after v1 sync");
		expect(await ctx.vault.read("Shelf/Book A/Chapter 1/Details.md")).toBe("remote edit after v1 sync\n");
		expect(r.createdLocal + r.createdRemote + r.deletedLocal + r.deletedRemote).toBe(0);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a page renamed in BookStack after the v1 sync: renamed in the vault at migration, never taken for a local rename", async () => {
		const { p1 } = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		const v1 = await v1Db(new Date(Date.now() + 5000));
		await ctx.api.updatePage(p1.id, { name: "Introduction" });
		ctx.saved = JSON.stringify(v1);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.exists("Shelf/Book A/Introduction.md")).toBe(true);
		expect(await ctx.vault.exists("Shelf/Book A/Intro.md")).toBe(false);
		expect((await ctx.api.getPage(p1.id)).name).toBe("Introduction"); // BookStack's name kept
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("never deletes on migration even if v1 points at missing files", async () => {
		await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		ctx.saved = JSON.stringify(await v1Db(new Date(Date.now() + 5000)));
		await ctx.vault.rm("Shelf/Book A/Intro.md");
		const r = await ctx.sync();
		expect(r.deletedRemote).toBe(0);
		expect(r.createdLocal).toBe(1); // re-downloaded instead
		expect(await ctx.vault.exists("Shelf/Book A/Intro.md")).toBe(true);
	});

	it("accepts v1 footers that duplicated inline tags", async () => {
		const shelf = await ctx.api.createShelf("Shelf");
		const book = await ctx.api.createBook("B");
		await ctx.api.setShelfBooks(shelf.id, [book.id]);
		await ctx.api.createPage({ book_id: book.id }, "P", "Body with #inline_tag here", [{ name: "inline tag", value: "" }]);
		await ctx.vault.put("Shelf/B/P.md", "Body with #inline_tag here\n\nTags: #inline_tag\n");
		const r = await ctx.sync();
		expect(ctx.conflicts).toEqual([]);
		expect(r.linked).toBe(3);
		expect(changes(await ctx.sync())).toBe(0);
	});
});
