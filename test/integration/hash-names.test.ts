/**
 * "#" in BookStack names. Obsidian cannot link to a note or folder whose name has "#" (it always
 * starts a heading in a link — verified in a real Obsidian). Names the plugin creates use the
 * full-width "＃" (looks the same); BookStack keeps "#" exactly, both ways. Items named with "#"
 * by earlier versions are found again (never duplicated) and renamed once.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, waitForBookStack, wipeBookStack } from "../support/harness";

const H = "＃"; // ＃
let ctx: Ctx;

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
});
afterEach(async () => {
	await ctx?.cleanup();
});

async function seedHash(shelfName = "Shelf") {
	const shelf = await ctx.api.createShelf(shelfName);
	const book = await ctx.api.createBook("C# Guide");
	await ctx.api.setShelfBooks(shelf.id, [book.id]);
	const chapter = await ctx.api.createChapter(book.id, "Ch. #1 & more");
	const page = await ctx.api.createPage({ chapter_id: chapter.id }, "Q&A #2", "Answers", []);
	return { shelf, book, chapter, page };
}

describe('"#" in BookStack names', () => {
	it('pulled as "＃" (linkable); BookStack names never change, renames go both ways', async () => {
		ctx = await makeCtx(["Shelf"]);
		const s = await seedHash();
		await ctx.sync();
		const note = `Shelf/C${H} Guide/Ch. ${H}1 & more/Q&A ${H}2.md`;
		expect(await ctx.vault.read(note)).toBe("Answers\n");
		expect(changes(await ctx.sync())).toBe(0);

		// an edit: content pushed, names untouched in BookStack
		await ctx.vault.put(note, "Answers, edited\n");
		expect((await ctx.sync()).pushed).toBe(1);
		expect((await ctx.api.getPage(s.page.id)).name).toBe("Q&A #2");
		expect((await ctx.api.listChapters()).find((c) => c.id === s.chapter.id)!.name).toBe("Ch. #1 & more");
		expect((await ctx.api.listBooks()).find((b) => b.id === s.book.id)!.name).toBe("C# Guide");

		// renamed in Obsidian → "#" in BookStack
		const renamed = `Shelf/C${H} Guide/Ch. ${H}1 & more/Q&A ${H}3.md`;
		await ctx.vault.rename(note, renamed);
		ctx.hint(note, renamed);
		await ctx.sync();
		expect((await ctx.api.getPage(s.page.id)).name).toBe("Q&A #3");
		// renamed in BookStack → "＃" in Obsidian
		await ctx.api.updatePage(s.page.id, { name: "Q&A #4" });
		await ctx.sync();
		expect(await ctx.vault.read(`Shelf/C${H} Guide/Ch. ${H}1 & more/Q&A ${H}4.md`)).toBe("Answers, edited\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("upgrade: items named with \"#\" by an earlier version are renamed once; BookStack untouched; nothing re-sent", async () => {
		ctx = await makeCtx(["Shelf"]);
		const s = await seedHash();
		await ctx.sync();
		// what 1.0.2 had: the same items with "#" in their local names
		const st = ctx.state();
		await ctx.vault.rename(`Shelf/C${H} Guide`, "Shelf/C# Guide");
		await ctx.vault.rename(`Shelf/C# Guide/Ch. ${H}1 & more`, "Shelf/C# Guide/Ch. #1 & more");
		await ctx.vault.rename(`Shelf/C# Guide/Ch. #1 & more/Q&A ${H}2.md`, "Shelf/C# Guide/Ch. #1 & more/Q&A #2.md");
		ctx.saved = JSON.stringify(st.toJSON()).split(H).join("#");
		const before = (await ctx.api.getPageContent(s.page.id)).rev;

		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.renamedForLinks).toBe(3); // book folder, chapter folder, note
		expect(await ctx.vault.read(`Shelf/C${H} Guide/Ch. ${H}1 & more/Q&A ${H}2.md`)).toBe("Answers\n");
		expect(await ctx.vault.stat("Shelf/C# Guide")).toBeNull();
		expect(changes(r)).toBe(0);
		expect((await ctx.api.getPageContent(s.page.id)).rev).toBe(before);
		expect((await ctx.api.listBooks()).find((b) => b.id === s.book.id)!.name).toBe("C# Guide");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it('first sync over a vault that already has the "#" names: paired, never duplicated', async () => {
		ctx = await makeCtx(["Shelf"]);
		await seedHash();
		await ctx.vault.put("Shelf/C# Guide/Ch. #1 & more/Q&A #2.md", "Answers\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.createdLocal + r.createdRemote).toBe(0);
		const notes = (await ctx.vault.tree()).filter((p) => p.endsWith(".md"));
		expect(notes).toEqual([`Shelf/C${H} Guide/Ch. ${H}1 & more/Q&A ${H}2.md`]);
		expect((await ctx.api.listPages()).map((p) => p.name)).toEqual(["Q&A #2"]);
	});

	it('a selected shelf folder named with "#" keeps syncing, and is renamed (setting updated)', async () => {
		ctx = await makeCtx(["C# Shelf"]);
		await seedHash("C# Shelf");
		await ctx.vault.mkdir("C# Shelf");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.read(`C${H} Shelf/C${H} Guide/Ch. ${H}1 & more/Q&A ${H}2.md`)).toBe("Answers\n");
		expect(ctx.renamedTargets).toEqual([["C# Shelf", `C${H} Shelf`]]);
		expect((await ctx.api.listShelves()).map((x) => x.name)).toEqual(["C# Shelf"]);
	});
});
