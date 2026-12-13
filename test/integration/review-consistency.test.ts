/**
 * Consistency, from the code review of the live 1.1.1: files shared or changed on one side,
 * failures that must neither repeat every sync nor be forgotten, renames that must stick.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BookStackError } from "../../src/core/bookstack-api";
import { changes, Ctx, makeClient, makeCtx, waitForBookStack, wipeBookStack } from "../support/harness";

const PNG1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);
const PNG2 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=",
	"base64",
);
const IMG = "_attachments/diagram.png";

let ctx: Ctx;
let bookId: number;

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	ctx = await makeCtx(["Shelf"]);
	const shelf = await ctx.api.createShelf("Shelf");
	const book = await ctx.api.createBook("Book");
	await ctx.api.setShelfBooks(shelf.id, [book.id]);
	bookId = book.id;
});
afterEach(async () => {
	await ctx.cleanup();
});

/** A page written in BookStack showing an image uploaded there. */
async function remotePage(name: string, text = "Intro") {
	const page = await ctx.api.createPage({ book_id: bookId }, name, "placeholder", []);
	const img = await ctx.api.uploadImage(page.id, "diagram.png", new Uint8Array(PNG1));
	await ctx.api.updatePage(page.id, { markdown: `${text}\n\n![Diagram](${img.url})` });
	return { page, img };
}

const gallery = async (pageId: number) =>
	(await ctx.api.request<{ data: { id: number }[] }>("GET", `image-gallery?filter[uploaded_to]=${pageId}`)).data;

describe("files changed on one side, text on the other", () => {
	it("an image changed in Obsidian while the text was edited in BookStack: both kept, no conflict", async () => {
		const { page, img } = await remotePage("Radar");
		await ctx.sync();
		await ctx.vault.put(IMG, PNG2);
		await ctx.api.updatePage(page.id, { markdown: `Intro edited in BookStack\n\n![Diagram](${img.url})` });
		const r = await ctx.sync();
		expect(ctx.conflicts).toEqual([]);
		expect(r.errors).toEqual([]);
		const md = (await ctx.api.getPageContent(page.id)).markdown;
		expect(md).toContain("Intro edited in BookStack"); // never pushed over
		expect(md).toContain(`(${img.url})`);
		expect(Buffer.from(await ctx.api.downloadImage(img.id)).equals(PNG2)).toBe(true); // and the new image is there
		expect(await ctx.vault.read("Shelf/Book/Radar.md")).toContain("Intro edited in BookStack");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("one image shown by two pages, changed in Obsidian: replaced once, neither page pushed again", async () => {
		const { img } = await remotePage("First");
		await ctx.api.createPage({ book_id: bookId }, "Second", `Same picture\n\n![Diagram](${img.url})`, []);
		await ctx.sync();
		await ctx.vault.put(IMG, PNG2);
		const r = await ctx.sync();
		expect(r.pushed).toBe(1); // the page that replaced it; the other one is up to date with it
		expect(Buffer.from(await ctx.api.downloadImage(img.id)).equals(PNG2)).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("failures that neither repeat every sync nor are forgotten", () => {
	it("an image BookStack cannot update is not pushed again every sync; a later change of the file is", async () => {
		const { page, img } = await remotePage("Radar");
		await ctx.sync();
		const replace = ctx.api.replaceImage.bind(ctx.api);
		ctx.api.replaceImage = async () => {
			throw new BookStackError("server", "The image is too large", 422);
		};
		await ctx.vault.put(IMG, PNG2);
		const r = await ctx.sync();
		expect(r.warnings.join("\n")).toMatch(/could not update .*diagram\.png in BookStack .*keeps the previous version until the file changes again/);
		expect(changes(await ctx.sync())).toBe(0); // not again and again
		ctx.api.replaceImage = replace;
		await ctx.vault.put(IMG, Buffer.concat([PNG2, Buffer.from([0])]));
		await ctx.sync();
		expect((await ctx.api.downloadImage(img.id)).length).toBe(PNG2.length + 1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toContain(`(${img.url})`);
	});

	it("an image that could not be downloaded is downloaded at the page's next pull", async () => {
		const download = ctx.api.downloadImage.bind(ctx.api);
		ctx.api.downloadImage = async () => {
			throw new BookStackError("server", "BookStack returned HTTP 500", 500);
		};
		const { page, img } = await remotePage("Radar");
		const r = await ctx.sync();
		expect(r.warnings.join("\n")).toMatch(/could not download .*tried again when the page is next pulled/);
		expect(await ctx.vault.read("Shelf/Book/Radar.md")).toContain(img.url);
		ctx.api.downloadImage = download;
		await ctx.api.updatePage(page.id, { markdown: `Intro, edited\n\n![Diagram](${img.url})` });
		const r2 = await ctx.sync();
		expect(r2.downloaded).toBe(1);
		expect(await ctx.vault.read("Shelf/Book/Radar.md")).toContain(`![[${IMG}]]`);
	});

	it("an image over the download limit is downloaded once the limit allows it", async () => {
		ctx.maxDownloadBytes = 10;
		const { page, img } = await remotePage("Radar");
		await ctx.sync();
		expect(await ctx.vault.read("Shelf/Book/Radar.md")).toContain(img.url);
		ctx.maxDownloadBytes = undefined;
		await ctx.api.updatePage(page.id, { markdown: `Intro, edited\n\n![Diagram](${img.url})` });
		expect((await ctx.sync()).downloaded).toBe(1);
	});

	it("an image whose first upload failed is still the plugin's own once uploaded: removing its embed deletes it", async () => {
		await ctx.vault.put("Shelf/Book/Note.md", "Text\n\n![[pic.png]]\n");
		await ctx.vault.put("Shelf/Book/pic.png", PNG1);
		const upload = ctx.api.uploadImage.bind(ctx.api);
		ctx.api.uploadImage = async () => {
			throw new BookStackError("server", "BookStack returned HTTP 500", 500);
		};
		const r = await ctx.sync();
		expect(r.warnings.join("\n")).toMatch(/could not upload/);
		ctx.api.uploadImage = upload;
		await ctx.vault.put("Shelf/Book/pic.png", PNG2); // changed: retried
		await ctx.sync();
		const id = (await ctx.state()).getByPath("Shelf/Book/Note.md")!.id;
		expect(await gallery(id)).toHaveLength(1);
		await ctx.vault.put("Shelf/Book/Note.md", "Text without the picture\n");
		await ctx.sync();
		expect(await gallery(id)).toHaveLength(0);
	});

	it("a page linking to a note whose deletion waits for confirmation is not pulled again every sync", async () => {
		await ctx.vault.put("Shelf/Book/Target.md", "Target\n");
		await ctx.vault.put("Shelf/Book/Linker.md", "Linker\n");
		await ctx.sync();
		const st = await ctx.state();
		const target = st.getByPath("Shelf/Book/Target.md")!.id;
		const linker = st.getByPath("Shelf/Book/Linker.md")!.id;
		await ctx.vault.rm("Shelf/Book/Target.md");
		ctx.guard = 0;
		ctx.confirm = false; // the deletion is not confirmed (dialog cancelled)
		await ctx.api.updatePage(linker, { markdown: `Linker, see [Target](${ctx.api.baseUrl}/link/${target})` });
		await ctx.sync();
		const again = await ctx.sync();
		expect(again.pulled).toBe(0);
	});
});

describe("renames that stick", () => {
	it("a rename sent while the move waits for its folder is kept: a later rename is not undone", async () => {
		await ctx.vault.put("Shelf/Book/A.md", "Text\n");
		await ctx.sync();
		const id = (await ctx.state()).getByPath("Shelf/Book/A.md")!.id;
		const createChapter = ctx.api.createChapter.bind(ctx.api);
		ctx.api.createChapter = async () => {
			throw new BookStackError("forbidden", "You do not have permission", 403);
		};
		await ctx.vault.mkdir("Shelf/Book/X");
		await ctx.vault.rename("Shelf/Book/A.md", "Shelf/Book/X/B.md");
		ctx.hint("Shelf/Book/A.md", "Shelf/Book/X/B.md");
		await ctx.sync();
		expect((await ctx.api.getPage(id)).name).toBe("B");
		await ctx.vault.rename("Shelf/Book/X/B.md", "Shelf/Book/X/C.md");
		ctx.hint("Shelf/Book/X/B.md", "Shelf/Book/X/C.md");
		const r = await ctx.sync();
		expect(await ctx.vault.read("Shelf/Book/X/C.md")).toBe("Text\n"); // not renamed back to B
		expect((await ctx.api.getPage(id)).name).toBe("C");
		expect(r.warnings.join("\n")).not.toMatch(/renamed on both sides/);
		ctx.api.createChapter = createChapter;
	});

	it("a chapter renamed in BookStack to the name of an images-only folder gets a free name, every sync works", async () => {
		await ctx.vault.put("Shelf/Book/Chap/Page.md", "Text\n");
		await ctx.vault.put("Shelf/Book/Images/pic.png", PNG1); // a folder without notes: not a chapter
		await ctx.sync();
		const chap = (await ctx.state()).getByPath("Shelf/Book/Chap")!.id;
		await ctx.api.updateChapter(chap, { name: "Images" });
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.read("Shelf/Book/Images (2)/Page.md")).toBe("Text\n");
		expect(Buffer.from(await ctx.vault.readBinary("Shelf/Book/Images/pic.png")).equals(PNG1)).toBe(true);
		expect((await ctx.sync()).errors).toEqual([]);
	});

	it("an interrupted case-only rename whose new name was taken meanwhile goes back to its old name, never onto the other file", async () => {
		await ctx.vault.put("Shelf/Book/Intro.md", "Mine\n");
		await ctx.sync();
		// stopped between the two steps of Intro → INTRO, and another note named INTRO.md appeared
		const saved = JSON.parse(ctx.saved!) as { entries: { path: string; pendingRename?: unknown }[] };
		const tmp = "Shelf/Book/INTRO.md.bsync-tmp-1";
		saved.entries.find((x) => x.path === "Shelf/Book/Intro.md")!.pendingRename = { tmp, to: "Shelf/Book/INTRO.md" };
		ctx.saved = JSON.stringify(saved);
		await ctx.vault.rename("Shelf/Book/Intro.md", tmp);
		await ctx.vault.put("Shelf/Book/INTRO.md", "Someone else's note\n");
		const id = (await ctx.state()).getByPath("Shelf/Book/Intro.md")!.id;
		await ctx.sync();
		expect(await ctx.vault.read("Shelf/Book/Intro.md")).toBe("Mine\n");
		expect((await ctx.api.getPageContent(id)).markdown).toBe("Mine"); // never the other note's text
		expect((await ctx.state()).getByPath("Shelf/Book/Intro.md")?.id).toBe(id);
	});
});
