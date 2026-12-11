import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, waitForBookStack, wipeBookStack } from "../support/harness";
import { hashText } from "../../src/core/content";

const PNG1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);
const PNG2 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=",
	"base64",
);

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

/** A page written in BookStack with an uploaded image and attachment, like a user would. */
async function remotePage(name: string, image = PNG1) {
	const page = await ctx.api.createPage({ book_id: bookId }, name, "placeholder", []);
	const img = await ctx.api.uploadImage(page.id, "wiring diagram.png", new Uint8Array(image));
	const att = await ctx.api.uploadAttachment(page.id, "datasheet.pdf", new TextEncoder().encode("%PDF-1.4 fake"));
	const markdown = `Intro\n\n![Wiring](${img.url})\n\nSee [the datasheet](${att.url}) and [a site](https://example.com/x.pdf).`;
	await ctx.api.updatePage(page.id, { markdown });
	return { page, img, att, markdown };
}

async function gallery(pageId: number) {
	return (await ctx.api.request<{ data: { id: number; url: string }[] }>("GET", `image-gallery?filter[uploaded_to]=${pageId}`)).data;
}

describe("downloading BookStack images and attachments", () => {
	it("pulls them into the attachment folder and links them the Obsidian way", async () => {
		const { page, img } = await remotePage("Radar");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.downloaded).toBe(2);
		expect(await ctx.vault.read("Shelf/Book/Radar.md")).toBe(
			"Intro\n\n![[_attachments/wiring diagram.png]]\n\nSee [[_attachments/datasheet.pdf]] and [a site](https://example.com/x.pdf).\n",
		);
		expect(Buffer.from(await ctx.vault.readBinary("_attachments/wiring diagram.png")).equals(PNG1)).toBe(true);
		expect(await ctx.vault.read("_attachments/datasheet.pdf")).toBe("%PDF-1.4 fake");
		expect(changes(await ctx.sync())).toBe(0);

		// editing the note pushes it back with the SAME BookStack image (no re-upload)
		await ctx.vault.put("Shelf/Book/Radar.md", (await ctx.vault.read("Shelf/Book/Radar.md")).replace("Intro", "Intro, edited"));
		const r2 = await ctx.sync();
		expect(r2.pushed).toBe(1);
		const md = (await ctx.api.getPageContent(page.id)).markdown;
		expect(md).toContain(`(${img.url})`);
		expect(md).toContain("Intro, edited");
		expect(await gallery(page.id)).toHaveLength(1);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("replaces the BookStack image in place when the downloaded file is edited, and never deletes it", async () => {
		const { page, img } = await remotePage("Radar");
		await ctx.sync();
		await ctx.vault.put("_attachments/wiring diagram.png", PNG2);
		const r = await ctx.sync();
		expect(r.pushed).toBe(1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toContain(`(${img.url})`);
		expect(Buffer.from(await ctx.api.downloadImage(img.id)).equals(PNG2)).toBe(true);

		// removing the embed locally must not delete an image we did not create (other pages may use it)
		await ctx.vault.put("Shelf/Book/Radar.md", "Intro without pictures\n");
		await ctx.sync();
		expect(await gallery(page.id)).toHaveLength(1);
	});

	it("downloads an image BookStack's editor inserted: a resized copy linked to the full image", async () => {
		const page = await ctx.api.createPage({ book_id: bookId }, "Pinout", "placeholder", []);
		const img = await ctx.api.uploadImage(page.id, "wiring diagram.png", new Uint8Array(PNG1));
		// what the editor writes: the display copy (scaled-1680-/), clickable to the full image
		const scaled = img.url.replace(/\/([^/]+)$/, "/scaled-1680-/$1");
		const markdown = `Intro\n\n[![wiring diagram.png](${scaled})](${img.url})`;
		await ctx.api.updatePage(page.id, { markdown });
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.downloaded).toBe(1);
		// still clickable to the full image; shown from the vault (a markdown image: Obsidian
		// does not display a ![[embed]] inside a link)
		expect(await ctx.vault.read("Shelf/Book/Pinout.md")).toBe(`Intro\n\n[![wiring diagram.png](_attachments/wiring%20diagram.png)](${img.url})\n`);
		expect(Buffer.from(await ctx.vault.readBinary("_attachments/wiring diagram.png")).equals(PNG1)).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);

		// editing the note sends back exactly the editor's markup (same image, no re-upload)
		await ctx.vault.put("Shelf/Book/Pinout.md", (await ctx.vault.read("Shelf/Book/Pinout.md")).replace("Intro", "Intro, edited"));
		expect((await ctx.sync()).pushed).toBe(1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe(markdown.replace("Intro", "Intro, edited"));
		expect(await gallery(page.id)).toHaveLength(1);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a book named with & and parentheses: the link is written the way Obsidian follows; links 1.0.2 wrote with %26 are repaired", async () => {
		const shelf = (await ctx.api.listShelves()).find((s) => s.name === "Shelf")!;
		const book = await ctx.api.createBook("DIY & Tools (old)");
		await ctx.api.setShelfBooks(shelf.id, [bookId, book.id]);
		const page = await ctx.api.createPage({ book_id: book.id }, "Pinout", "placeholder", []);
		const img = await ctx.api.uploadImage(page.id, "pinout.png", new Uint8Array(PNG1));
		const scaled = img.url.replace(/\/([^/]+)$/, "/scaled-1680-/$1");
		await ctx.api.updatePage(page.id, { markdown: `[![pinout.png](${scaled})](${img.url})` });
		ctx.vault.attachmentFolder = "./_attachments"; // next to the note, as in a real vault
		await ctx.sync();
		const note = "Shelf/DIY & Tools (old)/Pinout.md";
		const good = `[![pinout.png](Shelf/DIY%20&%20Tools%20%28old%29/_attachments/pinout.png)](${img.url})\n`;
		// "&" stays "&" (Obsidian reads link targets like decodeURI: "%26" would not be found)
		expect(await ctx.vault.read(note)).toBe(good);

		// as 1.0.2 wrote it (fully percent-encoded), in a book folder with "&"
		const st = ctx.state();
		const e = st.all().find((x) => x.path === note)!;
		const rec = e.assets!.find((a) => a.id === img.id)!;
		rec.link = "Shelf/DIY & Tools (old)/_attachments/pinout.png";
		rec.token = "![pinout.png](Shelf/DIY%20%26%20Tools%20%28old%29/_attachments/pinout.png)";
		const old = `[![pinout.png](Shelf/DIY%20%26%20Tools%20%28old%29/_attachments/pinout.png)](${img.url})\n`;
		await ctx.vault.put(note, old);
		e.hash = hashText(old);
		e.mtime = (await ctx.vault.stat(note))!.mtime;
		ctx.saved = JSON.stringify(st.toJSON());
		const before = (await ctx.api.getPageContent(page.id)).markdown;

		const r = await ctx.sync();
		expect(r.repairedLinks).toBe(1);
		expect(await ctx.vault.read(note)).toBe(`[![pinout.png](Shelf/DIY%20&%20Tools%20%28old%29/_attachments/pinout.png)](${img.url})\n`);
		expect(changes(r)).toBe(0); // nothing sent to BookStack: its markup is the same
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe(before);
		expect((await ctx.sync()).repairedLinks).toBe(0);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it(`in the user's own folder named with "#" (a sync folder "Notes #2"): linked by a name Obsidian finds (unique), old links repaired, a later same-named file does not take its place`, async () => {
		// the plugin never creates "#" names (they become "＃"), but the user's own folders may have it
		await ctx.cleanup();
		ctx = await makeCtx(["Shelf"], { root: "Notes #2" });
		await ctx.vault.mkdir("Notes #2");
		const shelf = (await ctx.api.listShelves()).find((s) => s.name === "Shelf")!;
		const book = await ctx.api.createBook("Guide");
		await ctx.api.setShelfBooks(shelf.id, [bookId, book.id]);
		const page = await ctx.api.createPage({ book_id: book.id }, "Pinout", "placeholder", []);
		const img = await ctx.api.uploadImage(page.id, "pinout.png", new Uint8Array(PNG1));
		await ctx.api.updatePage(page.id, { markdown: `Wiring: ![pinout.png](${img.url})` });
		ctx.vault.attachmentFolder = "./_attachments";
		await ctx.vault.put("Elsewhere/pinout.png", PNG2); // the user's own file with that name
		await ctx.sync();
		const note = "Notes #2/Shelf/Guide/Pinout.md";
		// "pinout.png" is taken elsewhere: Obsidian would show that one, so the download gets a free name
		expect(Buffer.from(await ctx.vault.readBinary("Notes #2/Shelf/Guide/_attachments/pinout 1.png")).equals(PNG1)).toBe(true);
		expect(await ctx.vault.read(note)).toBe("Wiring: ![[pinout 1.png]]\n");
		expect(await ctx.vault.resolveLink("pinout 1.png", note)).toBe("Notes #2/Shelf/Guide/_attachments/pinout 1.png");
		expect(changes(await ctx.sync())).toBe(0);

		// as 1.0.2 wrote it (a path with "%23": never found by Obsidian) → repaired by the next sync
		const st = ctx.state();
		const e = st.all().find((x) => x.path === "Shelf/Guide/Pinout.md")!;
		const rec = e.assets!.find((a) => a.id === img.id)!;
		rec.token = "![pinout 1.png](Notes%20%232/Shelf/Guide/_attachments/pinout%201.png)";
		const old = "Wiring: ![pinout 1.png](Notes%20%232/Shelf/Guide/_attachments/pinout%201.png)\n";
		await ctx.vault.put(note, old);
		e.hash = hashText(old);
		e.mtime = (await ctx.vault.stat(note))!.mtime;
		ctx.saved = JSON.stringify(st.toJSON());
		const r = await ctx.sync();
		expect(r.repairedLinks).toBe(1);
		expect(await ctx.vault.read(note)).toBe("Wiring: ![pinout 1.png](pinout%201.png)\n");
		expect(changes(r)).toBe(0);

		// the user adds another "pinout 1.png" that Obsidian would pick: the downloaded file is renamed
		await ctx.vault.put("Elsewhere/pinout 1.png", PNG2);
		const r2 = await ctx.sync();
		expect(r2.repairedLinks).toBe(1);
		expect(await ctx.vault.read(note)).toBe("Wiring: ![pinout 2.png](pinout%202.png)\n");
		expect(await ctx.vault.resolveLink("pinout 2.png", note)).toBe("Notes #2/Shelf/Guide/_attachments/pinout 2.png");
		expect(Buffer.from(await ctx.vault.readBinary("Notes #2/Shelf/Guide/_attachments/pinout 2.png")).equals(PNG1)).toBe(true);
		expect(Buffer.from(await ctx.vault.readBinary("Elsewhere/pinout 1.png")).equals(PNG2)).toBe(true); // the user's file untouched

		// editing the note sends BookStack its image (same one, not re-uploaded)
		await ctx.vault.put(note, (await ctx.vault.read(note)).replace("Wiring:", "Wiring (edited):"));
		expect((await ctx.sync()).pushed).toBe(1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe(`Wiring (edited): ![pinout 2.png](${img.url})`);
		expect(await gallery(page.id)).toHaveLength(1);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("downloads an image shared by two pages only once", async () => {
		const a = await remotePage("A");
		const b = await ctx.api.createPage({ book_id: bookId }, "B", `Reuse: ![x](${a.img.url})`, []);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const files = (await ctx.vault.tree()).filter((p) => p.startsWith("_attachments/") && p.endsWith(".png"));
		expect(files).toEqual(["_attachments/wiring diagram.png"]);
		expect(await ctx.vault.read("Shelf/Book/B.md")).toBe("Reuse: ![[_attachments/wiring diagram.png]]\n");
		expect(b.id).toBeGreaterThan(0);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("respects the download limit and does not retry on every sync", async () => {
		const { markdown } = await remotePage("Radar");
		ctx.maxDownloadBytes = 10; // bytes
		const r = await ctx.sync();
		expect(r.downloaded).toBe(0);
		expect(r.warnings.join("\n")).toMatch(/not downloaded .* download limit/);
		expect(await ctx.vault.read("Shelf/Book/Radar.md")).toBe(markdown + "\n");
		const r2 = await ctx.sync();
		expect(changes(r2)).toBe(0);
		expect(r2.warnings).toEqual([]);
	});

	it("leaves foreign /uploads/images/ URLs and disabled downloads alone", async () => {
		await ctx.api.createPage({ book_id: bookId }, "Foreign", "![x](https://other.example/uploads/images/gallery/2026-01/x.png)", []);
		ctx.maxDownloadBytes = 0;
		await remotePage("NoDownloads");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.downloaded).toBe(0);
		expect(await ctx.vault.read("Shelf/Book/Foreign.md")).toBe("![x](https://other.example/uploads/images/gallery/2026-01/x.png)\n");
		expect(await ctx.vault.exists("_attachments")).toBe(false);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("handles images in pages written with the WYSIWYG editor", async () => {
		const page = await ctx.api.createPage({ book_id: bookId }, "Visual", "placeholder", []);
		const img = await ctx.api.uploadImage(page.id, "photo.png", new Uint8Array(PNG1));
		await ctx.api.request("PUT", `pages/${page.id}`, { html: `<p>Look:</p><p><img src="${img.url}" alt="photo"></p>` });
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.downloaded).toBe(1);
		expect(await ctx.vault.read("Shelf/Book/Visual.md")).toMatch(/!\[\[_attachments\/photo\.png\]\]/);
		expect(changes(await ctx.sync())).toBe(0);
	});
});
