/**
 * The rest of the 1.1.1 code review, against the real BookStack: links Obsidian rewrites, one-way
 * modes as mirrors, exact tag identity, re-pairing after the sync data is lost, moves vs
 * re-created notes, names BookStack keeps, links whose text is an image, download sizes.
 * Every test here failed on 1.1.1.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";
import { hashText } from "../../src/core/content";

const PNG1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);
const PNG2 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=",
	"base64",
);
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
	vi.restoreAllMocks();
	await ctx.cleanup();
});

const gallery = async (pageId: number) =>
	(await ctx.api.request<{ data: { id: number; url: string }[] }>("GET", `image-gallery?filter[uploaded_to]=${pageId}`)).data;
const files = async () => (await ctx.vault.tree()).filter((p) => !p.endsWith("/"));

describe("links rewritten by Obsidian are not edits", () => {
	for (const direction of ["pull", "both"] as const) {
		it(`${direction}: a page renamed and the page linking to it edited in BookStack, in one sync: Obsidian's link update is not a local edit — no conflict`, async () => {
			ctx.vault.updateLinksOnRename = true; // like Obsidian's "Automatically update internal links"
			const target = await ctx.api.createPage({ book_id: seed.book.id }, "Target", "Target body", []);
			// reconciled after "Target": by then Obsidian has rewritten its link
			const linker = await ctx.api.createPage({ book_id: seed.book.id }, "Zed linker", `See [Target](${ctx.api.baseUrl}/link/${target.id}) here.`, []);
			await ctx.sync(direction);
			expect(await ctx.vault.read("Shelf/Book A/Zed linker.md")).toBe("See [[Target]] here.\n");
			await ctx.api.updatePage(target.id, { name: "Renamed target" });
			await ctx.api.updatePage(linker.id, { markdown: `See [Target](${ctx.api.baseUrl}/link/${target.id}) here, edited in BookStack.` });
			const r = await ctx.sync(direction);
			expect(ctx.conflicts).toEqual([]);
			expect(r.errors).toEqual([]);
			// BookStack's text, its link to the renamed note (with the text BookStack shows)
			expect(await ctx.vault.read("Shelf/Book A/Zed linker.md")).toBe("See [[Renamed target|Target]] here, edited in BookStack.\n");
			expect((await ctx.api.getPageContent(linker.id)).markdown).toBe(`See [Target](${ctx.api.baseUrl}/link/${target.id}) here, edited in BookStack.`);
			expect(changes(await ctx.sync(direction))).toBe(0);
		});
	}

	it("pull only: a link Obsidian rewrote is taken as the note's synced text (a later BookStack edit is pulled, nothing re-read)", async () => {
		ctx.vault.updateLinksOnRename = true;
		const target = await ctx.api.createPage({ book_id: seed.book.id }, "Target", "Target body", []);
		const linker = await ctx.api.createPage({ book_id: seed.book.id }, "Zed linker", `See [Target](${ctx.api.baseUrl}/link/${target.id}).`, []);
		await ctx.sync("pull");
		await ctx.api.updatePage(target.id, { name: "Renamed target" });
		await ctx.sync("pull");
		await ctx.sync("pull");
		const text = await ctx.vault.read("Shelf/Book A/Zed linker.md");
		// Obsidian's rewrite, taken as is — or, when BookStack itself touched the linking page on the
		// rename (some versions do), BookStack's text: either way a link to the renamed note
		expect(text).toMatch(/^See \[\[Renamed target(\|Target)?\]\]\.\n$/);
		expect(ctx.conflicts).toEqual([]);
		expect((await ctx.state()).getByPath("Shelf/Book A/Zed linker.md")!.hash).toBe(hashText(text)); // in sync, as it is
		const get = vi.spyOn(ctx.api, "getPageContent");
		expect(changes(await ctx.sync("pull"))).toBe(0);
		expect(get).not.toHaveBeenCalled();
		get.mockRestore();
		await ctx.api.updatePage(linker.id, { markdown: `See [Target](${ctx.api.baseUrl}/link/${target.id}), edited.` });
		await ctx.sync("pull");
		expect(ctx.conflicts).toEqual([]);
		expect(await ctx.vault.read("Shelf/Book A/Zed linker.md")).toBe("See [[Renamed target|Target]], edited.\n");
	});

	it("a link the user edited (another text) is a real edit: with a BookStack edit too, the user is asked", async () => {
		const target = await ctx.api.createPage({ book_id: seed.book.id }, "Target", "Target body", []);
		const linker = await ctx.api.createPage({ book_id: seed.book.id }, "Linker", `See [Target](${ctx.api.baseUrl}/link/${target.id}) here.`, []);
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/Linker.md", "See [[Target|the target]] here.\n");
		await ctx.api.updatePage(linker.id, { markdown: `See [Target](${ctx.api.baseUrl}/link/${target.id}) there.` });
		await ctx.sync();
		expect(ctx.conflicts.map((c) => c.path)).toEqual(["Shelf/Book A/Linker.md"]);
		expect(await ctx.vault.read("Shelf/Book A/Linker.md")).toBe("See [[Target|the target]] here.\n");
	});
});

describe("one-way modes are mirrors: nothing to choose", () => {
	it("push only, changed on both sides: the vault's version goes to BookStack, no question", async () => {
		await ctx.sync();
		await ctx.vault.put(INTRO, "Mine\n");
		await ctx.api.updatePage(seed.p1.id, { markdown: "Theirs" });
		const r = await ctx.sync("push");
		expect(ctx.conflicts).toEqual([]);
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe("Mine");
		expect(r.warnings.join("\n")).toMatch(/the vault's version replaced BookStack's \(push only/);
		expect(changes(await ctx.sync("push"))).toBe(0);
	});

	it("pull only, changed on both sides: BookStack's version replaces the note, no question", async () => {
		await ctx.sync();
		await ctx.vault.put(INTRO, "Mine\n");
		await ctx.api.updatePage(seed.p1.id, { markdown: "Theirs" });
		const r = await ctx.sync("pull");
		expect(ctx.conflicts).toEqual([]);
		expect(await ctx.vault.read(INTRO)).toContain("Theirs");
		expect(r.warnings.join("\n")).toMatch(/BookStack's version replaced the note \(pull only/);
		expect(changes(await ctx.sync("pull"))).toBe(0);
	});

	it("push only, a page changed only in BookStack: said once, not fetched again every sync; the next change in Obsidian replaces it", async () => {
		await ctx.sync();
		await ctx.api.updatePage(seed.p1.id, { markdown: "Edited in BookStack" });
		const r = await ctx.sync("push");
		expect(r.warnings.join("\n")).toMatch(/changed in BookStack — not downloaded \(push only/);
		const get = vi.spyOn(ctx.api, "getPageContent");
		const again = await ctx.sync("push");
		expect(get).not.toHaveBeenCalled();
		expect(again.warnings).toEqual([]);
		get.mockRestore();
		await ctx.vault.put(INTRO, "From the vault\n");
		await ctx.sync("push");
		expect((await ctx.api.getPageContent(seed.p1.id)).markdown).toBe("From the vault");
	});

	it("push only, a BookStack change reported but not downloaded is still downloaded once the mode is pull or two-way", async () => {
		await ctx.sync();
		await ctx.api.updatePage(seed.p1.id, { markdown: "Edited in BookStack" });
		await ctx.sync("push");
		await ctx.sync("push");
		expect(await ctx.vault.read(INTRO)).not.toContain("Edited in BookStack");
		const r = await ctx.sync("pull");
		expect(r.pulled).toBe(1);
		expect(await ctx.vault.read(INTRO)).toContain("Edited in BookStack");
	});

	it("first sync of an existing note in a one-way mode: the mirrored side wins without a question", async () => {
		await ctx.vault.put(INTRO, "Local before any sync\n");
		await ctx.sync("pull");
		expect(ctx.conflicts).toEqual([]);
		expect(await ctx.vault.read(INTRO)).toContain("Some **text**.");
	});
});

describe("BookStack content compared exactly", () => {
	it("a tag renamed in BookStack only by its case, and the note edited: the user is asked (the rename is not silently undone)", async () => {
		await ctx.sync();
		await ctx.vault.put(INTRO, (await ctx.vault.read(INTRO)).replace("Some **text**.", "Some **text**, edited."));
		await ctx.api.updatePage(seed.p1.id, { tags: [{ name: "Topic", value: "getting started" }] });
		await ctx.sync();
		expect(ctx.conflicts.map((c) => c.path)).toEqual([INTRO]);
		expect((await ctx.api.getPage(seed.p1.id)).tags?.map((t) => t.name)).toEqual(["Topic"]);
	});
});

describe("re-pairing after the sync data is lost", () => {
	it("pages with images and links to pages paired after them: paired without a question, nothing uploaded or downloaded again", async () => {
		const zeta = await ctx.api.createPage({ book_id: seed.book.id }, "Zeta", "Last page", []);
		const alpha = await ctx.api.createPage({ book_id: seed.book.id }, "Alpha", "placeholder", []);
		const img = await ctx.api.uploadImage(alpha.id, "diagram.png", new Uint8Array(PNG1));
		await ctx.api.updatePage(alpha.id, { markdown: `See [Zeta](${ctx.api.baseUrl}/link/${zeta.id}).\n\n![Diagram](${img.url})` });
		await ctx.sync();
		const before = await files();
		const alphaText = await ctx.vault.read("Shelf/Book A/Alpha.md");
		expect(alphaText).toMatch(/\[\[Zeta\]\]/);

		ctx.saved = null; // the plugin's sync data is lost (reinstall, new device, reset)
		const r = await ctx.sync();
		expect(ctx.conflicts).toEqual([]);
		expect(r.errors).toEqual([]);
		expect([r.downloaded, r.createdRemote, r.createdLocal, r.pushed, r.pulled]).toEqual([0, 0, 0, 0, 0]);
		expect(await files()).toEqual(before); // no "diagram 1.png"
		expect(await gallery(alpha.id)).toHaveLength(1); // nothing uploaded again
		expect(await ctx.vault.read("Shelf/Book A/Alpha.md")).toBe(alphaText);
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("a move made outside Obsidian, or a note deleted and another created", () => {
	async function seenEvents(vanished: Record<string, number>, appeared: Record<string, number>) {
		const saved = JSON.parse(ctx.saved!) as Record<string, unknown>;
		ctx.saved = JSON.stringify({ ...saved, vanished, appeared });
	}

	it("a note deleted in Obsidian and another with the same text created later: its page is deleted, a new one created (not renamed)", async () => {
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/Meeting 1.md", "## Template\n\n- [ ] item\n");
		await ctx.sync();
		const first = (await ctx.state()).getByPath("Shelf/Book A/Meeting 1.md")!.id;
		await ctx.vault.rm("Shelf/Book A/Meeting 1.md");
		await ctx.vault.put("Shelf/Book A/Meeting 2.md", "## Template\n\n- [ ] item\n");
		const t = Date.now();
		await seenEvents({ "Shelf/Book A/Meeting 1.md": t - 60000 }, { "Shelf/Book A/Meeting 2.md": t });
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const pages = await ctx.api.listPages();
		expect(pages.map((p) => p.id)).not.toContain(first);
		const second = pages.find((p) => p.name === "Meeting 2")!;
		expect(second.id).not.toBe(first);
	});

	it("a note moved by another program (seen leaving and arriving at once): recognised as moved, same page", async () => {
		await ctx.sync();
		const id = (await ctx.state()).getByPath(INTRO)!.id;
		await ctx.vault.rename(INTRO, "Shelf/Book A/Chapter 1/Intro moved.md");
		const t = Date.now();
		await seenEvents({ [INTRO]: t }, { "Shelf/Book A/Chapter 1/Intro moved.md": t + 200 });
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const page = await ctx.api.getPage(id);
		expect(page.name).toBe("Intro moved");
		expect(page.chapter_id).toBe(seed.chapter.id);
	});
});

describe("names", () => {
	it("a note renamed in the vault keeps the characters BookStack has that a file name cannot (Q: Why? → Q: Why not?)", async () => {
		const page = await ctx.api.createPage({ book_id: seed.book.id }, "Q: Why?", "Answer", []);
		await ctx.sync();
		expect(await ctx.vault.read("Shelf/Book A/Q_ Why_.md")).toBe("Answer\n");
		await ctx.vault.rename("Shelf/Book A/Q_ Why_.md", "Shelf/Book A/Q_ Why not_.md");
		ctx.hint("Shelf/Book A/Q_ Why_.md", "Shelf/Book A/Q_ Why not_.md");
		await ctx.sync();
		expect((await ctx.api.getPage(page.id)).name).toBe("Q: Why not?");
		await ctx.vault.rename("Shelf/Book A/Q_ Why not_.md", "Shelf/Book A/q_ why not_.md");
		ctx.hint("Shelf/Book A/Q_ Why not_.md", "Shelf/Book A/q_ why not_.md");
		await ctx.sync();
		expect((await ctx.api.getPage(page.id)).name).toBe("q: why not?");
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("links whose text is an image", () => {
	it("[![p](pic.png)](Target.md): an image linking to the page in BookStack, back exactly as written", async () => {
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/pic.png", PNG1);
		await ctx.vault.put("Shelf/Book A/Target.md", "Target\n");
		await ctx.vault.put("Shelf/Book A/Note.md", "Go: [![p](pic.png)](Target.md)\n");
		await ctx.sync();
		const st = await ctx.state();
		const target = st.getByPath("Shelf/Book A/Target.md")!.id;
		const note = st.getByPath("Shelf/Book A/Note.md")!.id;
		const md = (await ctx.api.getPageContent(note)).markdown;
		const g = await gallery(note);
		expect(md).toBe(`Go: [![p](${g[0].url})](${ctx.api.baseUrl}/link/${target})`);
		await ctx.api.updatePage(note, { markdown: md.replace("Go:", "Go now:") });
		await ctx.sync();
		expect(await ctx.vault.read("Shelf/Book A/Note.md")).toBe("Go now: [![p](pic.png)](Target.md)\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("[![thumb](thumb.png)](big.png): both images uploaded, the small one links to the big one; back exactly as written", async () => {
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/thumb.png", PNG1);
		await ctx.vault.put("Shelf/Book A/big.png", PNG2);
		await ctx.vault.put("Shelf/Book A/Gallery.md", "[![thumb](thumb.png)](big.png)\n");
		await ctx.sync();
		const id = (await ctx.state()).getByPath("Shelf/Book A/Gallery.md")!.id;
		const md = (await ctx.api.getPageContent(id)).markdown;
		expect(md).toMatch(/^\[!\[thumb\]\(http[^)]+\/uploads\/images\/[^)]+thumb\.png\)\]\(http[^)]+\/uploads\/images\/[^)]+big\.png\)$/);
		expect(await gallery(id)).toHaveLength(2);
		await ctx.api.updatePage(id, { markdown: `${md}\n\nCaption` });
		await ctx.sync();
		expect(await ctx.vault.read("Shelf/Book A/Gallery.md")).toBe("[![thumb](thumb.png)](big.png)\n\nCaption\n");
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("downloads", () => {
	it("an image over the download limit is never downloaded: its size is asked first", async () => {
		const page = await ctx.api.createPage({ book_id: seed.book.id }, "Big picture", "placeholder", []);
		const img = await ctx.api.uploadImage(page.id, "photo.png", new Uint8Array(PNG1));
		await ctx.api.updatePage(page.id, { markdown: `![Photo](${img.url})` });
		ctx.maxDownloadBytes = 10;
		const download = vi.spyOn(ctx.api, "downloadImage");
		const r = await ctx.sync();
		expect(download).not.toHaveBeenCalled();
		expect(r.warnings.join("\n")).toMatch(/photo\.png not downloaded .*download limit/);
		expect(await ctx.vault.read("Shelf/Book A/Big picture.md")).toContain(img.url);
	});

	it("an image BookStack's editor shows resized ([![x](…/scaled-1680-/x.png)](…/x.png)) that the vault already has is not downloaded again", async () => {
		await ctx.sync();
		await ctx.vault.put("Shelf/Book A/pic.png", PNG1);
		await ctx.vault.put("Shelf/Book A/Pictured.md", "![[pic.png]]\n");
		await ctx.sync();
		const id = (await ctx.state()).getByPath("Shelf/Book A/Pictured.md")!.id;
		const url = (await gallery(id))[0].url;
		const scaled = url.replace(/\/([^/]+)$/, "/scaled-1680-/$1");
		await ctx.api.updatePage(id, { markdown: `[![pic.png](${scaled})](${url})\n\nSaved with BookStack's editor` });
		const r = await ctx.sync();
		expect(r.downloaded).toBe(0);
		expect((await files()).filter((p) => p.endsWith(".png"))).toEqual(["Shelf/Book A/pic.png"]);
		expect(await ctx.vault.read("Shelf/Book A/Pictured.md")).toMatch(/pic\.png/);
		expect(changes(await ctx.sync())).toBe(0);
	});
});
