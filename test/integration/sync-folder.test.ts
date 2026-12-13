/**
 * Sync folder: the shelves live in a vault sub-folder; nothing outside it is touched.
 */
import { cp, mkdtemp, readFile, rm } from "fs/promises";
import { tmpdir } from "os";
import * as nodePath from "path";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const PNG1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);
const PNG2 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=",
	"base64",
);

const ctxs: Ctx[] = [];
async function newCtx(targets: string[], opts: { root?: string; dir?: string } = {}) {
	const c = await makeCtx(targets, opts);
	ctxs.push(c);
	// the plugin only syncs into an existing sync folder (and the engine enforces it)
	if (opts.root) await c.vault.mkdir(opts.root);
	return c;
}

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
});
afterEach(async () => {
	for (const c of ctxs.splice(0)) await c.cleanup();
});

async function snapshot(ctx: Ctx, paths: string[]) {
	const out: Record<string, string> = {};
	for (const p of paths) out[p] = (await readFile(nodePath.join(ctx.vault.root, ...p.split("/")))).toString("base64");
	return out;
}

async function gallery(ctx: Ctx, pageId: number) {
	return (await ctx.api.request<{ data: { id: number; url: string }[] }>("GET", `image-gallery?filter[uploaded_to]=${pageId}`)).data;
}

describe("sync folder", () => {
	it("pulls and pushes inside the sync folder only, never touching same-named folders outside it", async () => {
		const ctx = await newCtx(["Shelf"], { root: "Notes/BookStack" });
		await seedRemote(ctx.api, "Shelf");
		// unrelated content: a vault-root "Shelf" with the same layout, notes elsewhere
		await ctx.vault.put("Shelf/Book A/Intro.md", "my private note, not the BookStack one");
		await ctx.vault.put("Shelf/Book A/Extra.md", "never push me");
		await ctx.vault.put("Notes/Diary.md", "dear diary");
		const outside = ["Shelf/Book A/Intro.md", "Shelf/Book A/Extra.md", "Notes/Diary.md"];
		const before = await snapshot(ctx, outside);

		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings).toEqual([]);
		expect(await ctx.vault.read("Notes/BookStack/Shelf/Book A/Intro.md")).toBe(
			"---\ntags:\n  - topic/getting_started\n---\n# Hello\n\nSome **text**.\n",
		);
		expect(await snapshot(ctx, outside)).toEqual(before);
		expect((await ctx.api.listPages()).map((p) => p.name).sort()).toEqual(["Details", "Intro"]);

		await ctx.vault.put("Notes/BookStack/Shelf/Book A/New.md", "pushed from the sync folder");
		const r2 = await ctx.sync();
		expect(r2.createdRemote).toBe(1);
		expect((await ctx.api.listPages()).map((p) => p.name).sort()).toEqual(["Details", "Intro", "New"]);
		expect(await snapshot(ctx, outside)).toEqual(before);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a note moved out of the sync folder leaves BookStack (local copy untouched); moved back it is a new page", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		await ctx.vault.rename("BookStack/Shelf/Book A/Intro.md", "Elsewhere.md");
		ctx.hint("Shelf/Book A/Intro.md", "/Elsewhere.md"); // what the plugin records for a move out
		let r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(1);
		expect(r.deletedLocal + r.createdLocal + r.createdRemote).toBe(0);
		expect((await ctx.api.listPages()).map((p) => p.id)).toEqual([seed.p2.id]);
		expect(await ctx.vault.read("Elsewhere.md")).toBe("---\ntags:\n  - topic/getting_started\n---\n# Hello\n\nSome **text**.\n");
		expect(ctx.state().get(`page:${seed.p1.id}`)).toBeUndefined();
		expect(changes(await ctx.sync())).toBe(0);

		await ctx.vault.rename("Elsewhere.md", "BookStack/Shelf/Book A/Intro.md");
		ctx.hint("/Elsewhere.md", "Shelf/Book A/Intro.md");
		r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.createdRemote).toBe(1);
		expect((await ctx.api.listPages()).map((p) => p.name).sort()).toEqual(["Details", "Intro"]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a note moved to a folder inside the sync folder that is not a shelf leaves BookStack; the note itself is never touched", async () => {
		// a note written in a book, synced, then moved into a new folder created directly in the
		// sync folder: nothing syncs it there any more — like deleting it, for BookStack only
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		await ctx.vault.put("BookStack/Shelf/Book A/test.md", "fgdhe");
		expect((await ctx.sync()).createdRemote).toBe(1);
		const page = (await ctx.api.listPages()).find((p) => p.name === "test")!;
		await ctx.vault.mkdir("BookStack/test");
		await ctx.vault.rename("BookStack/Shelf/Book A/test.md", "BookStack/test/test.md");
		ctx.hint("Shelf/Book A/test.md", "test/test.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(1);
		expect(r.deletedLocal).toBe(0);
		expect((await ctx.api.listPages()).map((p) => p.id).sort()).toEqual([seed.p1.id, seed.p2.id].sort());
		for (let i = 0; i < 2; i++) {
			expect(changes(await ctx.sync())).toBe(0);
			expect(await ctx.vault.read("BookStack/test/test.md")).toBe("fgdhe"); // the user's note, untouched
		}
		// moved back into a book: a page again (a new one; the old one is in BookStack's recycle bin)
		await ctx.vault.rename("BookStack/test/test.md", "BookStack/Shelf/Book A/Chapter 1/test.md");
		ctx.hint("test/test.md", "Shelf/Book A/Chapter 1/test.md");
		const back = await ctx.sync();
		expect(back.errors).toEqual([]);
		expect(back.createdRemote).toBe(1);
		const again = (await ctx.api.listPages()).find((p) => p.name === "test")!;
		expect(again.chapter_id).toBe(seed.chapter.id);
		expect((await ctx.api.getPageContent(again.id)).markdown).toBe("fgdhe");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a whole book moved to the top of the sync folder leaves BookStack; its notes stay as they are", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		await ctx.vault.rename("BookStack/Shelf/Book A", "BookStack/Book A");
		ctx.hint("Shelf/Book A", "Book A");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBeGreaterThan(0);
		expect(await ctx.api.listPages()).toEqual([]);
		expect((await ctx.api.listBooks()).map((b) => b.name)).not.toContain("Book A");
		expect(await ctx.vault.read("BookStack/Book A/Intro.md")).toMatch(/# Hello/);
		expect(await ctx.vault.read("BookStack/Book A/Chapter 1/Details.md")).toBe("Chapter page body\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a note moved to an unsynced place inside the sync folder leaves BookStack at once (deleting it later changes nothing more)", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		await ctx.vault.mkdir("BookStack/Private/Book A");
		await ctx.vault.rename("BookStack/Shelf/Book A/Intro.md", "BookStack/Private/Book A/Intro.md");
		ctx.hint("Shelf/Book A/Intro.md", "Private/Book A/Intro.md");
		expect((await ctx.sync()).deletedRemote).toBe(1);
		expect((await ctx.api.listPages()).map((p) => p.id)).toEqual([seed.p2.id]);
		await ctx.vault.rm("BookStack/Private/Book A/Intro.md");
		expect(changes(await ctx.sync())).toBe(0);
		expect((await ctx.api.listPages()).map((p) => p.id)).toEqual([seed.p2.id]);
	});

	it("without a sync folder, moving a note out of the selected shelves removes it from BookStack too (same rule)", async () => {
		const ctx = await newCtx(["Shelf"]);
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		await ctx.vault.mkdir("Private");
		await ctx.vault.rename("Shelf/Book A/Intro.md", "Private/Intro.md");
		ctx.hint("Shelf/Book A/Intro.md", "Private/Intro.md");
		expect((await ctx.sync()).deletedRemote).toBe(1);
		expect((await ctx.api.listPages()).map((p) => p.id)).toEqual([seed.p2.id]);
		expect(await ctx.vault.exists("Private/Intro.md")).toBe(true);
	});

	it("a note moved out but edited in BookStack meanwhile is restored, not deleted", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		await ctx.api.updatePage(seed.p1.id, { markdown: "edited in BookStack meanwhile" });
		await ctx.vault.rename("BookStack/Shelf/Book A/Intro.md", "Elsewhere.md");
		ctx.hint("Shelf/Book A/Intro.md", "/Elsewhere.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(0);
		expect(r.warnings.join("\n")).toMatch(/moved out of the synced folders but changed in BookStack — restoring it/);
		expect(await ctx.vault.read("BookStack/Shelf/Book A/Intro.md")).toBe(
			"---\ntags:\n  - topic/getting_started\n---\nedited in BookStack meanwhile\n",
		);
		expect(await ctx.vault.read("Elsewhere.md")).toMatch(/Hello/); // the moved copy is untouched
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("moving many items out (or a whole shelf) needs confirmation; pull-only mode never deletes", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		ctx.guard = 1;
		ctx.confirm = false;
		await ctx.vault.rename("BookStack/Shelf/Book A", "Archive Book A");
		ctx.hint("Shelf/Book A", "/Archive Book A");
		let r = await ctx.sync();
		expect(ctx.deletionPrompts).toHaveLength(1);
		expect(ctx.deletionPrompts[0].total).toBe(4);
		expect(r.deletedRemote).toBe(0);
		expect((await ctx.api.listPages()).length).toBe(2);

		r = await ctx.sync("pull");
		expect(r.deletedRemote).toBe(0);
		expect(await ctx.vault.exists("BookStack/Shelf/Book A/Intro.md")).toBe(true); // mirrored back
		expect(await ctx.vault.exists("Archive Book A/Intro.md")).toBe(true);
		expect((await ctx.api.listBooks()).map((b) => b.id)).toEqual([seed.book.id]);
	});

	it("deselecting a shelf still never deletes (only an actual move out does)", async () => {
		// (changing the sync folder setting is guarded by the plugin: see plugin-sync-folder tests)
		const ctx = await newCtx(["Shelf", "Second"], { root: "BookStack" });
		await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		const before = JSON.stringify(await ctx.api.listPages());
		ctx.targets = ["Second"];
		expect(changes(await ctx.sync())).toBe(0);
		ctx.targets = ["Shelf", "Second"];
		expect(changes(await ctx.sync())).toBe(0);
		expect(JSON.stringify(await ctx.api.listPages())).toBe(before);
	});

	it("downloads into an attachment folder outside the sync folder, with full-path links, stably", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		ctx.vault.attachmentFolder = "_attachments"; // vault-level, outside the sync folder
		const { book } = await seedRemote(ctx.api, "Shelf");
		const page = await ctx.api.createPage({ book_id: book.id }, "Pictured", "x", []);
		const img = await ctx.api.uploadImage(page.id, "plan #2 [v1].png", new Uint8Array(PNG1));
		await ctx.api.updatePage(page.id, { markdown: `Plan:\n\n![plan](${img.url})` });

		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.downloaded).toBe(1);
		expect(await ctx.vault.read("BookStack/Shelf/Book A/Pictured.md")).toBe("Plan:\n\n![[_attachments/plan _2 _v1_.png]]\n");
		expect(Buffer.from(await ctx.vault.readBinary("_attachments/plan _2 _v1_.png")).equals(PNG1)).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);

		// edited outside the sync folder → replaced in place in BookStack
		await ctx.vault.put("_attachments/plan _2 _v1_.png", PNG2);
		const r2 = await ctx.sync();
		expect(r2.errors).toEqual([]);
		expect(Buffer.from(await ctx.api.downloadImage(img.id)).equals(PNG2)).toBe(true);
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe(`Plan:\n\n![plan _2 _v1_.png](${img.url})`);
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("embeds are pinned to the file they were synced with", () => {
	it("a same-named file added elsewhere (even one Obsidian would now prefer) is never uploaded instead", async () => {
		const ctx = await newCtx(["Shelf"]);
		await ctx.vault.put("Shelf/Book/pics/radar.png", PNG1);
		await ctx.vault.put("Shelf/Book/Radar.md", "![[radar.png]]\n");
		await ctx.sync();
		const page = (await ctx.api.listPages())[0];
		const [img] = await gallery(ctx, page.id);

		// decoy in the note's own folder: plain resolution would now pick it
		await ctx.vault.put("Shelf/Book/radar.png", PNG2);
		await ctx.vault.put("Shelf/Book/Radar.md", "![[radar.png]]\n\nedited text\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.pushed).toBe(1);
		const after = await gallery(ctx, page.id);
		expect(after.map((i) => i.id)).toEqual([img.id]);
		expect(Buffer.from(await ctx.api.downloadImage(img.id)).equals(PNG1)).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);

		// the pinned file is edited → that one (not the decoy) replaces the BookStack image
		await ctx.vault.put("Shelf/Book/pics/radar.png", Buffer.concat([PNG1, Buffer.from([0])]));
		await ctx.sync();
		expect((await ctx.api.downloadImage(img.id)).length).toBe(PNG1.length + 1);

		// the pinned file disappears (outside Obsidian) → the different same-named file is NOT
		// uploaded in its place: BookStack keeps its copy, the user is told once
		await ctx.vault.rm("Shelf/Book/pics/radar.png");
		await ctx.vault.put("Shelf/Book/Radar.md", "![[radar.png]]\n\nedited again\n");
		const r3 = await ctx.sync();
		expect(r3.errors).toEqual([]);
		expect(r3.warnings.join("\n")).toMatch(/pics\/radar\.png is missing — BookStack keeps its copy/);
		const imgs = await gallery(ctx, page.id);
		expect(imgs.map((i) => i.id)).toEqual([img.id]);
		expect((await ctx.api.downloadImage(img.id)).length).toBe(PNG1.length + 1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toContain(`(${img.url})`);
		const r4 = await ctx.sync();
		expect(changes(r4)).toBe(0);
		expect(r4.warnings).toEqual([]);
	});

	it("a pinned file moved outside Obsidian is still followed when its content is identical", async () => {
		const ctx = await newCtx(["Shelf"]);
		await ctx.vault.put("Shelf/Book/pics/radar.png", PNG1);
		await ctx.vault.put("Shelf/Book/Radar.md", "![[radar.png]]\n");
		await ctx.sync();
		const page = (await ctx.api.listPages())[0];
		const [img] = await gallery(ctx, page.id);
		await ctx.vault.put("archive/radar.png", PNG1);
		await ctx.vault.rm("Shelf/Book/pics");
		await ctx.vault.put("Shelf/Book/Radar.md", "![[radar.png]]\n\nedited\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings).toEqual([]);
		expect((await gallery(ctx, page.id)).map((i) => i.id)).toEqual([img.id]);
		expect(ctx.state().all().find((e) => e.type === "page")!.assets![0].path).toBe("archive/radar.png");
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("embedded files inside folders the sync itself renames", () => {
	it("follow a book rename pulled from BookStack without any warning or re-upload", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		await ctx.vault.put("BookStack/Shelf/Book/_img/radar.png", PNG1);
		await ctx.vault.put("BookStack/Shelf/Book/Radar.md", "![[radar.png]]\n");
		await ctx.sync();
		const page = (await ctx.api.listPages())[0];
		const [img] = await gallery(ctx, page.id);
		const book = (await ctx.api.listBooks())[0];
		await ctx.api.renameBook(book.id, "Book Renamed");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings).toEqual([]);
		const entry = ctx.state().all().find((e) => e.type === "page")!;
		expect(entry.path).toBe("Shelf/Book Renamed/Radar.md");
		expect(entry.assets![0].path).toBe("Shelf/Book Renamed/_img/radar.png");
		expect(changes(await ctx.sync())).toBe(0);
		// and an edit afterwards still uses the same BookStack image
		await ctx.vault.put("BookStack/Shelf/Book Renamed/Radar.md", "![[radar.png]]\n\nmore\n");
		await ctx.sync();
		expect((await gallery(ctx, page.id)).map((i) => i.id)).toEqual([img.id]);
	});
});

describe("links to downloaded files in folders with special characters", () => {
	it('a path with "#" (no link with it works in Obsidian): linked by the file name, and round-trips', async () => {
		const ctx = await newCtx(["Shelf"], { root: "Notes #2" });
		ctx.vault.attachmentFolder = "./_attachments"; // next to the note: the path has "#" (the sync folder's name)
		const shelf = await ctx.api.createShelf("Shelf");
		const book = await ctx.api.createBook("C# Guide");
		await ctx.api.setShelfBooks(shelf.id, [book.id]);
		const page = await ctx.api.createPage({ book_id: book.id }, "Basics", "x", []);
		const img = await ctx.api.uploadImage(page.id, "diagram.png", new Uint8Array(PNG1));
		await ctx.api.updatePage(page.id, { markdown: `See:\n\n![d](${img.url})` });

		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.downloaded).toBe(1);
		const note = await ctx.vault.read("Notes #2/Shelf/C＃ Guide/Basics.md");
		// was "![diagram.png](Notes%20%232/Shelf/C%23%20Guide/…)", which Obsidian never finds
		expect(note).toBe("See:\n\n![[diagram.png]]\n");
		expect(await ctx.vault.resolveLink("diagram.png", "Notes #2/Shelf/C＃ Guide/Basics.md")).toBe("Notes #2/Shelf/C＃ Guide/_attachments/diagram.png");
		expect(Buffer.from(await ctx.vault.readBinary("Notes #2/Shelf/C＃ Guide/_attachments/diagram.png")).equals(PNG1)).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);

		// editing the note keeps the BookStack image (no literal link text ends up in BookStack)
		await ctx.vault.put("Notes #2/Shelf/C＃ Guide/Basics.md", note.replace("See:", "See this:"));
		const r2 = await ctx.sync();
		expect(r2.pushed).toBe(1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe(`See this:\n\n![diagram.png](${img.url})`);
		expect((await gallery(ctx, page.id)).map((i) => i.id)).toEqual([img.id]);
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("sync folder moved while a sync is running", () => {
	it("stops the run instead of recreating the old folder; the next run is clean", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.vault.mkdir("BookStack");
		await ctx.sync();
		// someone adds a book in BookStack; while the next sync runs, the user moves the folder
		const book2 = await ctx.api.createBook("Book Two");
		await ctx.api.addBookToShelf(seed.shelf.id, book2.id);
		await ctx.api.createPage({ book_id: book2.id }, "New page", "hi", []);
		const getShelf = ctx.api.getShelf.bind(ctx.api);
		let moved = false;
		ctx.api.getShelf = async (id: number) => {
			const res = await getShelf(id);
			if (!moved) {
				moved = true;
				await ctx.vault.rename("BookStack", "Moved");
			}
			return res;
		};
		await expect(ctx.sync()).rejects.toThrow(/sync folder "BookStack" was moved or removed during the sync/);
		expect(await ctx.vault.exists("BookStack")).toBe(false); // not recreated

		ctx.root = "Moved";
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote + r.deletedLocal).toBe(0);
		expect(await ctx.vault.exists("Moved/Shelf/Book Two/New page.md")).toBe(true);
		expect((await ctx.api.listBooks()).map((b) => b.name).sort()).toEqual(["Book A", "Book Two"]);
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("moving a dedicated vault into a sub-folder of another vault", () => {
	for (const preserveTimestamps of [true, false]) {
		it(`re-links everything with no transfer at all (${preserveTimestamps ? "moved" : "copied, new timestamps"})`, async () => {
			// --- the dedicated vault, synced at its root (like today)
			const a = await newCtx(["Shelf"]);
			const seed = await seedRemote(a.api, "Shelf");
			await a.vault.put("mmwave_radar.png", PNG1); // root image, uploaded
			await a.vault.put("Shelf/Book A/Radar.md", "Wiring:\n\n![[mmwave_radar.png]]\n");
			const withImg = await a.api.createPage({ book_id: seed.book.id }, "From BookStack", "x", []);
			const remoteImg = await a.api.uploadImage(withImg.id, "shot.png", new Uint8Array(PNG2));
			await a.api.updatePage(withImg.id, { markdown: `![shot](${remoteImg.url})` });
			let r = await a.sync();
			expect(r.errors).toEqual([]);
			expect(changes(await a.sync())).toBe(0);
			const pagesBefore = JSON.stringify(await a.api.listPages());
			const radarPage = (await a.api.listPages()).find((p) => p.name === "Radar")!;
			const galleryBefore = await gallery(a, radarPage.id);
			expect(galleryBefore).toHaveLength(1);

			// --- the main vault, with unrelated content and traps
			const bDir = await mkdtemp(nodePath.join(tmpdir(), "bsync-main-"));
			const b = await newCtx(["Shelf"], { root: "BookStack", dir: bDir });
			await b.vault.put("Shelf/Book A/Intro.md", "main vault's own note with a shelf-like path");
			await b.vault.put("mmwave_radar.png", Buffer.from("a different picture, same name, vault root"));
			await b.vault.put("Journal/today.md", "unrelated");
			const outside = ["Shelf/Book A/Intro.md", "mmwave_radar.png", "Journal/today.md"];
			const outsideBefore = await snapshot(b, outside);

			// move the dedicated vault's content (not its .trash/.obsidian) into BookStack/
			await cp(a.vault.root, nodePath.join(bDir, "BookStack"), {
				recursive: true,
				preserveTimestamps,
				filter: (src) => !nodePath.basename(src).startsWith("."),
			});
			b.saved = a.saved; // the plugin folder (settings + sync database) was copied over

			r = await b.sync();
			expect(r.errors).toEqual([]);
			expect(r.warnings).toEqual([]);
			expect(changes(r)).toBe(0);
			expect(r.conflicts).toBe(0);
			expect(JSON.stringify(await b.api.listPages())).toBe(pagesBefore);
			expect((await gallery(b, radarPage.id)).map((i) => i.id)).toEqual(galleryBefore.map((i) => i.id));
			expect(await snapshot(b, outside)).toEqual(outsideBefore);
			expect(changes(await b.sync())).toBe(0);

			// and it keeps working: an edit inside the sync folder is pushed with the right picture
			await b.vault.put("BookStack/Shelf/Book A/Radar.md", "Wiring (edited):\n\n![[mmwave_radar.png]]\n");
			r = await b.sync();
			expect(r.pushed).toBe(1);
			expect((await gallery(b, radarPage.id)).map((i) => i.id)).toEqual(galleryBefore.map((i) => i.id));
			expect(Buffer.from(await b.api.downloadImage(galleryBefore[0].id)).equals(PNG1)).toBe(true);
			expect(await snapshot(b, outside)).toEqual(outsideBefore);
			await rm(bDir, { recursive: true, force: true }).catch(() => undefined);
		});
	}
});

describe("second review regressions", () => {
	it("links to downloaded files whose name contains parentheses round-trip", async () => {
		const ctx = await newCtx(["Shelf"], { root: "BookStack" });
		const shelf = await ctx.api.createShelf("Shelf");
		const book = await ctx.api.createBook("C# Guide");
		await ctx.api.setShelfBooks(shelf.id, [book.id]);
		const page = await ctx.api.createPage({ book_id: book.id }, "Shots", "x", []);
		const img = await ctx.api.uploadImage(page.id, "Screenshot (1).png", new Uint8Array(PNG1));
		await ctx.api.updatePage(page.id, { markdown: `![s](${img.url})` });
		await ctx.sync();
		const note = await ctx.vault.read("BookStack/Shelf/C＃ Guide/Shots.md");
		expect(note).toBe("![Screenshot (1).png](_attachments/Screenshot%20%281%29.png)\n");
		await ctx.vault.put("BookStack/Shelf/C＃ Guide/Shots.md", note + "\nmore\n");
		await ctx.sync();
		expect((await ctx.api.getPageContent(page.id)).markdown).toBe(`![Screenshot (1).png](${img.url})\n\nmore`);
		expect((await gallery(ctx, page.id)).map((i) => i.id)).toEqual([img.id]);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("after a picture is renamed, a NEW file with the old name is uploaded, not mapped to the renamed one", async () => {
		const ctx = await newCtx(["Shelf"]);
		await ctx.vault.put("Shelf/Book/a.png", PNG1);
		await ctx.vault.put("Shelf/Book/N.md", "![[a.png]]\n");
		await ctx.sync();
		const page = (await ctx.api.listPages())[0];
		const [orig] = await gallery(ctx, page.id);
		// rename a.png → b.png in Obsidian (the plugin records it), Obsidian rewrites the link
		await ctx.vault.rename("Shelf/Book/a.png", "Shelf/Book/b.png");
		const st = ctx.state();
		st.relocateAssets("Shelf/Book/a.png", "Shelf/Book/b.png");
		ctx.saved = JSON.stringify(st.toJSON());
		// then a new, different a.png is embedded too
		await ctx.vault.put("Shelf/Book/a.png", PNG2);
		await ctx.vault.put("Shelf/Book/N.md", "![[b.png]]\n\n![[a.png]]\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const imgs = await gallery(ctx, page.id);
		expect(imgs).toHaveLength(2);
		const md = (await ctx.api.getPageContent(page.id)).markdown;
		const urlOf = (name: string) => md.split(`![${name}](`)[1].split(")")[0];
		expect(urlOf("b.png")).toBe(orig.url); // renamed file keeps its BookStack image
		const newA = imgs.find((i) => i.url === urlOf("a.png"))!;
		expect(newA.id).not.toBe(orig.id);
		expect(Buffer.from(await ctx.api.downloadImage(newA.id)).equals(PNG2)).toBe(true);
		expect(Buffer.from(await ctx.api.downloadImage(orig.id)).equals(PNG1)).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a file whose upload failed is retried after it moves (it is never kept as 'missing')", async () => {
		const ctx = await newCtx(["Shelf"]);
		await ctx.vault.put("Shelf/Book/pics/x.png", "not an image");
		await ctx.vault.put("Shelf/Book/N.md", "![[x.png]]\n");
		const r1 = await ctx.sync();
		expect(r1.warnings.join("\n")).toMatch(/could not upload/);
		// moved outside Obsidian and fixed
		await ctx.vault.rm("Shelf/Book/pics");
		await ctx.vault.put("archive/x.png", PNG1);
		await ctx.vault.put("Shelf/Book/N.md", "![[x.png]]\n\nretry\n");
		const r2 = await ctx.sync();
		expect(r2.warnings.join("\n")).not.toMatch(/missing/);
		const page = (await ctx.api.listPages())[0];
		expect(await gallery(ctx, page.id)).toHaveLength(1);
		expect((await ctx.api.getPageContent(page.id)).markdown).toMatch(/^!\[x\.png\]\(http/);
	});

	it("a case-only rename interrupted between its two steps is completed by the next run (no deletion)", async () => {
		const ctx = await newCtx(["Shelf"]);
		const seed = await seedRemote(ctx.api, "Shelf");
		await ctx.sync();
		await ctx.api.updatePage(seed.p1.id, { name: "INTRO" });
		const rename = ctx.vault.rename.bind(ctx.vault);
		let fail = true;
		ctx.vault.rename = async (from: string, to: string) => {
			if (fail && from.includes(".bsync-tmp-")) {
				fail = false;
				throw Object.assign(new Error("simulated stop between the two steps"), { fatal: true });
			}
			return rename(from, to);
		};
		await expect(ctx.sync()).rejects.toThrow(/simulated stop/);
		expect((await ctx.vault.tree()).some((p) => p.includes(".bsync-tmp-"))).toBe(true);

		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote + r.deletedLocal + r.createdRemote + r.createdLocal).toBe(0);
		expect(await ctx.vault.tree()).toContain("Shelf/Book A/INTRO.md");
		expect((await ctx.vault.tree()).some((p) => p.includes(".bsync-tmp-"))).toBe(false);
		expect((await ctx.api.listPages()).map((p) => p.id).sort()).toEqual([seed.p1.id, seed.p2.id].sort());
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("re-downloading an image reuses an identical file instead of creating 'name 1.png'", async () => {
		const ctx = await newCtx(["Shelf"]);
		const { book } = await seedRemote(ctx.api, "Shelf");
		const page = await ctx.api.createPage({ book_id: book.id }, "Pic", "x", []);
		const img = await ctx.api.uploadImage(page.id, "shot.png", new Uint8Array(PNG1));
		await ctx.api.updatePage(page.id, { markdown: `![s](${img.url})` });
		await ctx.sync();
		// links lost (e.g. a run stopped before saving them) and the note gone: pulled again
		ctx.saved = null;
		await ctx.vault.rm("Shelf/Book A/Pic.md");
		await ctx.sync();
		const files = (await ctx.vault.tree()).filter((p) => p.startsWith("_attachments/"));
		expect(files).toEqual(["_attachments/", "_attachments/shot.png"]);
		expect(await ctx.vault.read("Shelf/Book A/Pic.md")).toBe("![[_attachments/shot.png]]\n");
	});
});
