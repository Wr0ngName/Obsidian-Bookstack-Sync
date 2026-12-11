/**
 * Setting "Keep the BookStack ID in each note" (`bookstack: page/<id>` in the note's properties):
 * off by default (notes carry no plugin data); on, it recognises a note for certain when it was
 * moved outside Obsidian AND edited, or when the sync data is lost; a copy becomes a new page.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const INTRO = "Shelf/Book A/Intro.md";
const DETAILS = "Shelf/Book A/Chapter 1/Details.md";
let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	ctx = await makeCtx(["Shelf"]);
	seed = await seedRemote(ctx.api, "Shelf");
});
afterEach(async () => {
	await ctx.cleanup();
});

const pageNames = async () => (await ctx.api.listPages()).map((p) => p.name).sort();

describe('setting "Keep the BookStack ID in each note"', () => {
	it("off (default): notes carry no plugin data", async () => {
		await ctx.sync();
		expect(await ctx.vault.read(INTRO)).not.toMatch(/bookstack:/);
	});

	it("on: every synced note gets its ID once; nothing is sent to BookStack; a second sync does nothing", async () => {
		await ctx.sync();
		const rev = (await ctx.api.getPageContent(seed.p1.id)).rev;
		ctx.idProperty = true;
		const r = await ctx.sync();
		expect(r.idsWritten).toBe(2);
		expect(await ctx.vault.read(INTRO)).toBe(`---\ntags:\n  - topic/getting_started\nbookstack: page/${seed.p1.id}\n---\n# Hello\n\nSome **text**.\n`);
		expect(await ctx.vault.read(DETAILS)).toBe(`---\nbookstack: page/${seed.p2.id}\n---\nChapter page body\n`);
		expect(changes(r)).toBe(0);
		expect((await ctx.api.getPageContent(seed.p1.id)).rev).toBe(rev);
		const r2 = await ctx.sync();
		expect(r2.idsWritten).toBe(0);
		expect(changes(r2)).toBe(0);
		// an edit is sent without the property
		await ctx.vault.put(DETAILS, (await ctx.vault.read(DETAILS)).replace("body", "body, edited"));
		await ctx.sync();
		expect((await ctx.api.getPageContent(seed.p2.id)).markdown).toBe("Chapter page body, edited");
	});

	it("a note moved outside Obsidian AND edited is recognised by its ID: same page, moved and updated", async () => {
		ctx.idProperty = true;
		await ctx.sync();
		const text = await ctx.vault.read(INTRO);
		await ctx.vault.rm(INTRO);
		await ctx.vault.put("Shelf/Book A/Chapter 1/Intro.md", text.replace("Some **text**.", "Some **text**, edited elsewhere."));
		const r = await ctx.sync(); // no rename hint: done outside Obsidian
		expect(r.errors).toEqual([]);
		const p = await ctx.api.getPageContent(seed.p1.id);
		expect(p.chapter_id).toBe(seed.chapter.id);
		expect(p.markdown).toBe("# Hello\n\nSome **text**, edited elsewhere.");
		expect(await pageNames()).toEqual(["Details", "Intro"]); // no new page, nothing deleted
	});

	it("sync data lost: notes are linked back to their pages by ID (even renamed meanwhile), no duplicates", async () => {
		ctx.idProperty = true;
		await ctx.sync();
		await ctx.vault.rename(INTRO, "Shelf/Book A/Introduction.md");
		ctx.saved = null; // the plugin's sync data is gone
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.createdLocal + r.createdRemote).toBe(0);
		expect((await ctx.vault.tree()).filter((p) => p.endsWith(".md")).sort()).toEqual(["Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Introduction.md"]);
		expect((await ctx.api.getPageContent(seed.p1.id)).name).toBe("Introduction"); // the same page, renamed like the note
		expect(await pageNames()).toEqual(["Details", "Introduction"]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a copy of a note (same ID) becomes a new page, reported; its property gets the new ID; the original keeps its page", async () => {
		ctx.idProperty = true;
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/Intro copy.md", await ctx.vault.read(INTRO));
		const r = await ctx.sync();
		expect(r.warnings.join("\n")).toMatch(/Intro copy\.md: has the BookStack ID of "Shelf\/Book A\/Intro\.md" \(a copy\?\) — created as a new page/);
		const copy = (await ctx.api.listPages()).find((p) => p.name === "Intro copy")!;
		expect(copy.id).not.toBe(seed.p1.id);
		expect(await ctx.vault.read("Shelf/Book A/Intro copy.md")).toMatch(new RegExp(`bookstack: page/${copy.id}\\n`));
		expect(await ctx.vault.read(INTRO)).toMatch(new RegExp(`bookstack: page/${seed.p1.id}\\n`));
		expect(changes(await ctx.sync())).toBe(0);
	});
});
