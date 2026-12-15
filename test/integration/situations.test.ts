/**
 * Rare but plausible situations no other test reached (found by listing the code lines no test
 * ran): each set up as it happens for a user, against the real BookStack.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookStackError } from "../../src/core/bookstack-api";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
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
	await ctx.sync();
});
afterEach(async () => {
	await ctx.cleanup();
});

describe("a page deleted in BookStack", () => {
	it("push only: the note is sent again as a page (BookStack mirrors the vault)", async () => {
		await ctx.api.deletePage(seed.p1.id);
		const r = await ctx.sync("push");
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/deleted in BookStack, re-uploading \(push mode\)/);
		const again = (await ctx.api.listPages()).find((p) => p.name === "Intro")!;
		expect(again.id).not.toBe(seed.p1.id);
		expect((await ctx.api.getPageContent(again.id)).markdown).toContain("Some **text**.");
		expect(changes(await ctx.sync("push"))).toBe(0);
	});

	it("pull only, the note edited meanwhile: the note is kept (unlinked), never deleted", async () => {
		await ctx.vault.put(INTRO, "Edited in Obsidian\n");
		await ctx.api.deletePage(seed.p1.id);
		const r = await ctx.sync("pull");
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/deleted in BookStack but modified locally — kept locally, now unlinked/);
		expect(await ctx.vault.read(INTRO)).toBe("Edited in Obsidian\n");
		expect(ctx.state().getByPath(INTRO)).toBeUndefined();
	});
});

describe("renames that cannot happen as planned", () => {
	it('a note named with "#" by an earlier version, whose linkable name ("＃") is taken: left as it is, said', async () => {
		const page = await ctx.api.createPage({ book_id: seed.book.id }, "C# tips", "Tips", []);
		await ctx.sync();
		// what an earlier version had: "#" in the note's name; and a note of the user's own has the new name
		const st = ctx.state();
		await ctx.vault.rename("Shelf/Book A/C＃ tips.md", "Shelf/Book A/C# tips.md");
		ctx.saved = JSON.stringify(st.toJSON()).split("C＃ tips").join("C# tips");
		await ctx.vault.put("Shelf/Book A/C＃ tips.md", "The user's own note\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/not renamed to "C＃ tips" \(that name is taken\)/);
		expect(await ctx.vault.read("Shelf/Book A/C# tips.md")).toBe("Tips\n");
		expect(await ctx.vault.read("Shelf/Book A/C＃ tips.md")).toBe("The user's own note\n");
		expect((await ctx.api.getPage(page.id)).name).toBe("C# tips");
	});

	it("a shelf renamed in BookStack to the name of a folder that already exists: the folder is not renamed, said", async () => {
		await ctx.vault.put("Other/notes.md", "Not a shelf\n");
		await ctx.api.renameShelf(seed.shelf.id, "Other");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/Shelf renamed to "Other" but folder "Other" already exists; folder not renamed/);
		expect(await ctx.vault.read(INTRO)).toContain("Some **text**.");
		expect(await ctx.vault.read("Other/notes.md")).toBe("Not a shelf\n");
	});

	it("a chapter folder renamed outside Obsidian while one of its notes was deleted: renamed in BookStack, that page deleted", async () => {
		const gone = await ctx.api.createPage({ chapter_id: seed.chapter.id }, "Gone", "Gone text", []);
		await ctx.sync();
		await ctx.vault.rm("Shelf/Book A/Chapter 1/Gone.md");
		await ctx.vault.rename("Shelf/Book A/Chapter 1", "Shelf/Book A/Chapter One"); // no rename event (another program)
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await ctx.api.listChapters()).map((c) => [c.id, c.name])).toEqual([[seed.chapter.id, "Chapter One"]]);
		expect((await ctx.api.listPages()).map((p) => p.id)).not.toContain(gone.id);
		expect((await ctx.api.getPage(seed.p2.id)).chapter_id).toBe(seed.chapter.id);
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("a case-only rename interrupted by a crash, found at the next start", () => {
	/** The sync data as left by a run stopped between the two steps of a case-only rename. */
	function interrupted(path: string, tmp: string, to: string): void {
		const saved = JSON.parse(ctx.saved!) as { entries: { path: string; pendingRename?: unknown }[] };
		saved.entries.find((x) => x.path === path)!.pendingRename = { tmp, to };
		ctx.saved = JSON.stringify(saved);
	}

	it("the old and the new name both taken meanwhile: left under its temporary name, said, nothing moved onto another note", async () => {
		const tmp = "Shelf/Book A/INTRO.md.bsync-tmp-1";
		interrupted(INTRO, tmp, "Shelf/Book A/INTRO.md");
		await ctx.vault.rename(INTRO, tmp);
		await ctx.vault.put("Shelf/Book A/INTRO.md", "Someone's note\n");
		await ctx.vault.put(INTRO, "Another note\n");
		const r = await ctx.sync();
		expect(r.warnings.join("\n")).toMatch(/an interrupted rename left it as ".*INTRO\.md\.bsync-tmp-1", and both .* are taken now: rename it by hand/);
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toContain("Some **text**."); // never another note's text
	});

	it("finishing it fails (file locked): said, and finished by the next sync", async () => {
		const tmp = "Shelf/Book A/INTRO.md.bsync-tmp-1";
		interrupted(INTRO, tmp, "Shelf/Book A/INTRO.md");
		await ctx.vault.rename(INTRO, tmp);
		const rename = ctx.vault.rename.bind(ctx.vault);
		let once = true;
		ctx.vault.rename = async (from: string, to: string) => {
			if (once && from === tmp) {
				once = false;
				throw new Error("EBUSY: resource busy or locked");
			}
			return rename(from, to);
		};
		const r = await ctx.sync();
		expect(r.warnings.join("\n")).toMatch(/could not finish an interrupted rename \(EBUSY.*\); will retry/);
		await ctx.sync();
		expect(await ctx.vault.read("Shelf/Book A/INTRO.md")).toContain("Some **text**.");
		expect(ctx.state().getByPath("Shelf/Book A/INTRO.md")?.id).toBe(seed.p1.id);
	});

	it("neither step had happened: nothing to finish, nothing changes", async () => {
		interrupted(INTRO, "Shelf/Book A/INTRO.md.bsync-tmp-1", "Shelf/Book A/INTRO.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.read(INTRO)).toContain("Some **text**.");
		expect(ctx.state().getByPath(INTRO)?.id).toBe(seed.p1.id);
		expect(changes(r)).toBe(0);
	});

	it("it was a shelf folder: finished, and the shelf stays selected under its new name", async () => {
		interrupted("Shelf", "SHELF.bsync-tmp-1", "SHELF");
		await ctx.vault.rename("Shelf", "SHELF.bsync-tmp-1");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(ctx.renamedTargets).toContainEqual(["Shelf", "SHELF"]);
		expect(ctx.targets).toEqual(["SHELF"]);
		expect(await ctx.vault.read("SHELF/Book A/Intro.md")).toContain("Some **text**.");
	});
});

describe("files", () => {
	it("an image no longer used whose deletion BookStack fails: said, the sync goes on", async () => {
		await ctx.vault.put("Shelf/Book A/pic.png", PNG);
		await ctx.vault.put(INTRO, "With a picture\n\n![[pic.png]]\n");
		await ctx.sync();
		ctx.api.deleteImage = async () => {
			throw new BookStackError("server", "BookStack returned HTTP 500", 500);
		};
		await ctx.vault.put(INTRO, "Without the picture\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/pic\.png is no longer used by the note, but could not be deleted from BookStack \(BookStack returned HTTP 500\)/);
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe("Without the picture");
	});
});
