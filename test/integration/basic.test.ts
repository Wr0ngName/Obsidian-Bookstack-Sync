import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

let ctx: Ctx;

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

describe("initial sync", () => {
	it("pulls a whole remote tree, then is idempotent", async () => {
		const seed = await seedRemote(ctx.api, "Shelf");
		const html = await ctx.api.request<{ id: number }>("POST", "pages", {
			book_id: seed.book.id,
			name: "Wysiwyg page",
			html: "<p>Para <strong>bold</strong></p><ul><li>item</li></ul>",
		});

		const r1 = await ctx.sync();
		expect(r1.errors).toEqual([]);
		expect(await ctx.vault.tree()).toEqual([
			"Shelf/",
			"Shelf/Book A/",
			"Shelf/Book A/Chapter 1/",
			"Shelf/Book A/Chapter 1/Details.md",
			"Shelf/Book A/Intro.md",
			"Shelf/Book A/Wysiwyg page.md",
		]);
		expect(await ctx.vault.read("Shelf/Book A/Intro.md")).toBe(
			"---\ntags:\n  - topic/getting_started\n---\n# Hello\n\nSome **text**.\n",
		);
		expect(await ctx.vault.read("Shelf/Book A/Wysiwyg page.md")).toBe("Para **bold**\n\n- item\n");
		expect(html.id).toBeGreaterThan(0);

		const r2 = await ctx.sync();
		expect(changes(r2)).toBe(0);
		expect(r2.errors).toEqual([]);
		expect(ctx.state().size).toBe(6); // shelf, book, chapter, 3 pages
	});

	it("pushes a whole local tree, then is idempotent", async () => {
		await ctx.vault.put("Shelf/My Book/Note one.md", "First note #idea\n");
		await ctx.vault.put("Shelf/My Book/Chap/Deep note.md", "---\ntags: [status/in_progress]\n---\nDeep\n");
		await ctx.vault.put("Shelf/My Book/Empty.md", "");
		await ctx.vault.put("Shelf/My Book/image.png", "binary-ish");

		const r1 = await ctx.sync();
		expect(r1.errors).toEqual([]);
		expect(r1.createdRemote).toBe(6);

		const shelves = await ctx.api.listShelves();
		expect(shelves.map((s) => s.name)).toEqual(["Shelf"]);
		const shelf = await ctx.api.getShelf(shelves[0].id);
		expect(shelf.books.map((b) => b.name)).toEqual(["My Book"]);
		const pages = await ctx.api.listPages();
		expect(pages.map((p) => p.name).sort()).toEqual(["Deep note", "Empty", "Note one"]);
		const deep = await ctx.api.getPageContent(pages.find((p) => p.name === "Deep note")!.id);
		expect(deep.markdown).toBe("Deep");
		expect(deep.tags).toEqual([{ name: "status", value: "in_progress" }]); // as typed
		const one = await ctx.api.getPageContent(pages.find((p) => p.name === "Note one")!.id);
		expect(one.tags).toEqual([{ name: "idea", value: "" }]);
		const chapters = await ctx.api.listChapters();
		expect(chapters.map((c) => c.name)).toEqual(["Chap"]);

		const r2 = await ctx.sync();
		expect(changes(r2)).toBe(0);
		expect(r2.errors).toEqual([]);
		// local files untouched by a no-op sync
		expect(await ctx.vault.read("Shelf/My Book/Chap/Deep note.md")).toBe("---\ntags: [status/in_progress]\n---\nDeep\n");
	});

	it("does nothing outside the selected targets", async () => {
		await ctx.vault.put("Other/Book/Note.md", "x");
		await seedRemote(ctx.api, "Not selected");
		const r = await ctx.sync();
		expect(changes(r)).toBe(0);
		expect((await ctx.api.listShelves()).map((s) => s.name)).toEqual(["Not selected"]);
		expect(await ctx.vault.tree()).toEqual(["Other/", "Other/Book/", "Other/Book/Note.md"]);
	});
});

describe("content changes", () => {
	beforeEach(async () => {
		await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
	});

	it("pushes a local edit", async () => {
		await ctx.vault.put("Shelf/Book A/Intro.md", "---\ntags:\n  - topic/getting_started\n  - new\n---\nChanged locally\n");
		const r = await ctx.sync();
		expect(r.pushed).toBe(1);
		expect(r.pulled).toBe(0);
		const page = (await ctx.api.listPages()).find((p) => p.name === "Intro")!;
		const c = await ctx.api.getPageContent(page.id);
		expect(c.markdown).toBe("Changed locally");
		expect(c.tags).toEqual(
			expect.arrayContaining([
				{ name: "topic", value: "getting started" },
				{ name: "new", value: "" },
			]),
		);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("pulls a remote edit", async () => {
		const page = (await ctx.api.listPages()).find((p) => p.name === "Details")!;
		await ctx.api.updatePage(page.id, { markdown: "Edited in BookStack" });
		const r = await ctx.sync();
		expect(r.pulled).toBe(1);
		expect(await ctx.vault.read("Shelf/Book A/Chapter 1/Details.md")).toBe("Edited in BookStack\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("asks on conflicting edits and honours each answer", async () => {
		const page = (await ctx.api.listPages()).find((p) => p.name === "Details")!;
		const path = "Shelf/Book A/Chapter 1/Details.md";

		await ctx.api.updatePage(page.id, { markdown: "remote v1" });
		await ctx.vault.put(path, "local v1\n");
		ctx.resolution = "skip";
		let r = await ctx.sync();
		expect(ctx.conflicts).toHaveLength(1);
		expect(ctx.conflicts[0].reason).toBe("both-modified");
		expect(r.conflicts).toBe(1);
		expect(await ctx.vault.read(path)).toBe("local v1\n");

		ctx.resolution = "local";
		r = await ctx.sync();
		expect(r.pushed).toBe(1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe("local v1");

		await ctx.api.updatePage(page.id, { markdown: "remote v2" });
		await ctx.vault.put(path, "local v2\n");
		ctx.resolution = "remote";
		r = await ctx.sync();
		expect(r.pulled).toBe(1);
		expect(await ctx.vault.read(path)).toBe("remote v2\n");
		expect(ctx.conflicts).toHaveLength(3);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("treats identical edits on both sides as no conflict", async () => {
		const page = (await ctx.api.listPages()).find((p) => p.name === "Details")!;
		await ctx.api.updatePage(page.id, { markdown: "same text" });
		await ctx.vault.put("Shelf/Book A/Chapter 1/Details.md", "same text\r\n\r\n");
		const r = await ctx.sync();
		expect(ctx.conflicts).toHaveLength(0);
		expect(r.errors).toEqual([]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("respects pull-only and push-only directions", async () => {
		const page = (await ctx.api.listPages()).find((p) => p.name === "Details")!;
		const path = "Shelf/Book A/Chapter 1/Details.md";
		await ctx.vault.put(path, "local only edit\n");
		let r = await ctx.sync("pull");
		expect(r.pushed).toBe(0);
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe("Chapter page body");

		r = await ctx.sync("push");
		expect(r.pushed).toBe(1);

		await ctx.api.updatePage(page.id, { markdown: "remote only edit" });
		r = await ctx.sync("push");
		expect(r.pulled).toBe(0);
		expect(await ctx.vault.read(path)).toBe("local only edit\n");
		r = await ctx.sync("pull");
		expect(r.pulled).toBe(1);
		expect(await ctx.vault.read(path)).toBe("remote only edit\n");
	});
});
