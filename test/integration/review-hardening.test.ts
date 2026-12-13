/**
 * Data safety, from the code review of the live 1.1.1: each test reproduces a scenario the review
 * found to lose or overwrite data, and checks it no longer does.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookStackError } from "../../src/core/bookstack-api";
import { Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const INTRO = "Shelf/Book A/Intro.md";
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

describe("never overwrite, never resurrect (code review)", () => {
	it("a skipped conflict is never pushed over by the link pass, even when a link target appears in the same run", async () => {
		await ctx.sync();
		// the note links to a note that does not exist yet: pushed with the literal [[…]]
		await ctx.vault.put(INTRO, "Intro text, see [[Brand new]]\n");
		await ctx.sync();
		// both sides edited (a conflict), and the link target is created in the same run
		await ctx.vault.put(INTRO, "Intro edited in Obsidian, see [[Brand new]]\n");
		await ctx.api.updatePage(seed.p1.id, { markdown: "Edited in BookStack" });
		await ctx.vault.put("Shelf/Book A/Brand new.md", "New note\n");
		ctx.resolution = "skip";
		const r = await ctx.sync();
		expect(r.conflicts).toBe(1);
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe("Edited in BookStack"); // not overwritten
		expect(await ctx.vault.read(INTRO)).toBe("Intro edited in Obsidian, see [[Brand new]]\n");
	});

	it("'keep Obsidian' in Sync now is not applied when BookStack changed while the dialog was open", async () => {
		await ctx.sync();
		await ctx.vault.put(INTRO, "Mine\n");
		await ctx.api.updatePage(seed.p1.id, { markdown: "Theirs" });
		ctx.resolution = async () => {
			await ctx.api.updatePage(seed.p1.id, { markdown: "Theirs, edited while you were choosing" });
			return "local" as const;
		};
		const r = await ctx.sync();
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe("Theirs, edited while you were choosing");
		expect(r.conflicts).toBe(1);
		expect(r.warnings.join("\n")).toMatch(/changed in BookStack while you were choosing — nothing applied, asked again/);
	});

	it("a book deleted in BookStack whose folder keeps other files is never recreated, whether its deletion is cancelled or confirmed", async () => {
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/diagram.png", new Uint8Array([1, 2, 3])); // a file the sync does not manage
		await ctx.api.deleteBook(seed.book.id);
		ctx.guard = 1; // 2 notes to trash: asks
		ctx.confirm = false;
		const r1 = await ctx.sync();
		expect(r1.skippedDeletions).toBeGreaterThan(0);
		expect(await ctx.vault.read(INTRO)).toBeTruthy(); // nothing deleted
		await ctx.sync(); // still cancelled
		expect(await ctx.api.listBooks()).toEqual([]); // regression: the folder was taken for a NEW book and recreated
		ctx.confirm = true;
		await ctx.sync();
		await ctx.sync();
		expect(await ctx.vault.stat(INTRO)).toBeNull(); // the notes went to the trash
		expect(await ctx.vault.stat("Shelf/Book A/diagram.png")).not.toBeNull(); // the other file stays
		expect(await ctx.api.listBooks()).toEqual([]);
	});

	it("a pull never replaces an edit saved while it was downloading", async () => {
		await ctx.sync();
		await ctx.api.updatePage(seed.p1.id, { markdown: "Edited in BookStack" });
		ctx.vault.beforeReplace = async (p) => {
			if (p.endsWith("Intro.md")) await ctx.vault.put(p, "Typed while the sync was downloading\n");
		};
		const r = await ctx.sync();
		ctx.vault.beforeReplace = undefined;
		expect(await ctx.vault.read(INTRO)).toBe("Typed while the sync was downloading\n");
		expect(r.warnings.join("\n")).toMatch(/Intro\.md: changed while syncing, will retry next run/);
	});

	it("a new note whose files and links could not be sent stays pending, and is completed by the next sync", async () => {
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/New.md", "See [[Intro]]\n");
		const update = ctx.api.updatePage.bind(ctx.api);
		ctx.api.updatePage = async () => {
			throw new BookStackError("server", "BookStack unavailable (HTTP 500)", 500);
		};
		const r1 = await ctx.sync();
		ctx.api.updatePage = update;
		expect(r1.errors.length).toBe(1);
		const page = (await ctx.api.listPages()).find((p) => p.name === "New")!;
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe("See [[Intro]]"); // created, links not converted yet
		await ctx.sync(); // regression: it was recorded as in sync, so raw [[…]] stayed in BookStack forever
		expect((await ctx.api.getPageContent(page.id)).markdown).toMatch(/^See \[Intro\]\(.*\/link\/\d+\)$/);
	});

	it("the deletion threshold counts the whole sync: a folder emptied during the run is asked about", async () => {
		await ctx.api.createPage({ book_id: seed.book.id }, "Extra", "extra", []);
		await ctx.sync();
		// a page moved out of its chapter, the chapter deleted, another page deleted
		await ctx.vault.rename("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Details.md");
		ctx.hint("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		await ctx.vault.rm("Shelf/Book A/Extra.md");
		ctx.guard = 1;
		ctx.confirm = false;
		await ctx.sync();
		// 1 page deleted first (within the threshold), then the chapter: 2 in one sync → asked
		expect(ctx.deletionPrompts.some((d) => d.plan.some((p) => p.type === "chapter"))).toBe(true);
		expect((await ctx.api.listChapters()).map((c) => c.id)).toEqual([seed.chapter.id]); // not confirmed: kept
		expect((await ctx.api.getPageContent(seed.p2.id)).chapter_id).toBeNull(); // the moved page is out of it
	});

	it("one note that cannot be written does not stop the sync for the others", async () => {
		await ctx.sync();
		ctx.idProperty = true;
		const replace = ctx.vault.replace.bind(ctx.vault);
		ctx.vault.replace = async (p, expected, content) => {
			if (p.endsWith("Intro.md")) throw new Error("EBUSY: file locked");
			return replace(p, expected, content);
		};
		const r = await ctx.sync();
		ctx.vault.replace = replace;
		expect(r.errors.map((e) => e.path)).toEqual([INTRO]);
		expect(await ctx.vault.read("Shelf/Book A/Chapter 1/Details.md")).toMatch(/bookstack: page\//); // the others go on
	});
});

describe("moved out of the synced shelves = deleted in BookStack, the note kept", () => {
	it("a note moved to an unselected folder, then the chapter it came from deleted: both leave BookStack in one sync, the note stays", async () => {
		await ctx.cleanup();
		ctx = await makeCtx(["Shelf"], { root: "BookStack" });
		await ctx.vault.mkdir("BookStack");
		await ctx.sync();
		await ctx.vault.mkdir("BookStack/Elsewhere");
		await ctx.vault.rename("BookStack/Shelf/Book A/Chapter 1/Details.md", "BookStack/Elsewhere/Details.md");
		ctx.hint("Shelf/Book A/Chapter 1/Details.md", "Elsewhere/Details.md");
		await ctx.vault.rm("BookStack/Shelf/Book A/Chapter 1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await ctx.api.listPages()).map((p) => p.id)).toEqual([seed.p1.id]);
		expect(await ctx.api.listChapters()).toEqual([]);
		expect(await ctx.vault.read("BookStack/Elsewhere/Details.md")).toBe("Chapter page body\n");
		expect(r.warnings.join("\n")).not.toMatch(/postponed/);
		const again = await ctx.sync();
		expect([again.pushed, again.pulled, again.createdLocal, again.createdRemote, again.deletedLocal, again.deletedRemote]).toEqual([0, 0, 0, 0, 0, 0]);
	});

	it("a note moved to another synced place before its folder is deleted keeps its page (moved, not deleted)", async () => {
		await ctx.sync();
		await ctx.vault.rename("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Details.md");
		ctx.hint("Shelf/Book A/Chapter 1/Details.md", "Shelf/Book A/Details.md");
		await ctx.vault.rm("Shelf/Book A/Chapter 1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const page = await ctx.api.getPage(seed.p2.id);
		expect(page.chapter_id || null).toBeNull(); // moved out of the chapter first…
		expect(await ctx.api.listChapters()).toEqual([]); // …then the chapter deleted
		expect((await ctx.api.getPageContent(seed.p2.id)).markdown).toBe("Chapter page body");
	});
});

describe("text read and written exactly (code review)", () => {
	it("a BookStack page that starts like properties (---, lines, ---) stays text in the note, and nothing loops", async () => {
		const md = "---\ntitle: not a property\n---\nThe rest of the page.";
		await ctx.api.updatePage(seed.p1.id, { markdown: md });
		await ctx.sync();
		const note = await ctx.vault.read(INTRO);
		// the page's tags are the note's properties; the "---" text follows them, as text
		expect(note).toMatch(/^---\ntags:\n(?: {2}- .*\n)+---\n---\ntitle: not a property\n---\nThe rest of the page\.\n$/);
		await ctx.api.updatePage(seed.p1.id, { markdown: md, tags: [] });
		await ctx.sync();
		expect(await ctx.vault.read(INTRO)).toBe(`---\n---\n${md}\n`); // no properties: an empty block keeps it text
		const plain = await ctx.vault.read(INTRO);
		const r = await ctx.sync(); // stable: nothing pushed back, nothing pulled again
		expect([r.pushed, r.pulled, r.conflicts]).toEqual([0, 0, 0]);
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe(md);
		// an edit in Obsidian goes to BookStack with the "---" text intact
		await ctx.vault.put(INTRO, plain.replace("The rest", "Edited: the rest"));
		await ctx.sync();
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe(md.replace("The rest", "Edited: the rest"));
	});

	it("tags named like object properties and links that look like tags sync exactly", async () => {
		await ctx.sync();
		await ctx.vault.put(INTRO, "See [[#Own heading]] and [[Intro#x|#alias]]. Tags #constructor #__proto__\n\n# Own heading\n");
		await ctx.sync();
		const page = await ctx.api.getPage(seed.p1.id);
		expect((page.tags ?? []).map((t) => t.name).sort()).toEqual(["__proto__", "constructor"]);
		const r = await ctx.sync();
		expect([r.pushed, r.pulled, r.conflicts]).toEqual([0, 0, 0]);
	});

	it("an Obsidian link kept from the last sync follows the note when it now names another page", async () => {
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/Target.md", "Target v1\n");
		await ctx.vault.put(INTRO, "Go to [[Target]]\n");
		await ctx.sync();
		const first = (await ctx.state()).all().find((e) => e.path === "Shelf/Book A/Target.md")!.id;
		// the target note is replaced: deleted in BookStack (trashed locally), a new note of that name made
		await ctx.api.deletePage(first);
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/Target.md", "Target v2\n");
		await ctx.vault.put(INTRO, "Go to [[Target]] now\n");
		await ctx.sync();
		const second = (await ctx.state()).all().find((e) => e.path === "Shelf/Book A/Target.md")!.id;
		expect(second).not.toBe(first);
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toContain(`/link/${second})`);
	});
});
