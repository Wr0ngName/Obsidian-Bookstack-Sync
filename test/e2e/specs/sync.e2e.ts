/**
 * Everyday syncing in a real Obsidian: what the user does in the vault (Obsidian's own create,
 * rename, move, delete — with Obsidian updating links) and what BookStack really ends up with.
 */
import { expect } from "@wdio/globals";
import { BOOKSTACK_LINK, bs, getPage, listPages, pageByName, seed, updatePage, uploadImage, wipe } from "../support/bookstack";
import { browser } from "@wdio/globals";
import { create, exists, modify, notices, read, rename, syncNow, trash, until } from "../support/obsidian";

let ids: Awaited<ReturnType<typeof seed>>;

describe("syncing (real Obsidian)", () => {
	before(async () => {
		await wipe();
		ids = await seed();
	});

	it("pulls the shelves into the vault, tags as properties", async () => {
		await syncNow();
		expect(await exists("Shelf/Book A/Chapter 1/Details.md")).toBe(true);
		expect(await read("Shelf/Book A/Intro.md")).toBe("---\ntags:\n  - topic/getting_started\n---\n# Hello\n\nSome **text**.\n");
	});

	it("a note created in Obsidian becomes a page; an edit is pushed", async () => {
		await create("Shelf/Book A/New.md", "Hello from Obsidian\n");
		await syncNow();
		const page = await pageByName("New");
		expect(page?.markdown).toBe("Hello from Obsidian");
		await modify("Shelf/Book A/New.md", "Edited in Obsidian\n");
		await syncNow();
		expect((await getPage(page!.id)).markdown).toBe("Edited in Obsidian");
	});

	it("renaming in Obsidian renames the page; Obsidian updates the links, which stay BookStack links", async () => {
		await create("Shelf/Book A/Linker.md", "See [[New]].\n");
		await syncNow();
		const target = (await pageByName("New"))!;
		expect((await pageByName("Linker"))!.markdown).toBe(`See [New](${BOOKSTACK_LINK}/link/${target.id}).`);

		await rename("Shelf/Book A/New.md", "Shelf/Book A/Renamed.md");
		await until(async () => (await read("Shelf/Book A/Linker.md")) === "See [[Renamed]].\n", "Obsidian updates the link");
		await syncNow();
		expect((await getPage(target.id)).name).toBe("Renamed"); // same page, renamed
		expect((await pageByName("Linker"))!.markdown).toBe(`See [Renamed](${BOOKSTACK_LINK}/link/${target.id}).`);
	});

	it("moving a note into a chapter moves the page", async () => {
		await rename("Shelf/Book A/Renamed.md", "Shelf/Book A/Chapter 1/Renamed.md");
		await syncNow();
		const p = (await pageByName("Renamed"))!;
		expect(p.chapter_id).toBe(ids.chapter.id);
		expect(await read("Shelf/Book A/Linker.md")).toBe("See [[Renamed]].\n"); // still resolves (unique name)
	});

	it("deleting a note in Obsidian deletes the page; links to it go back to as written", async () => {
		await trash("Shelf/Book A/Chapter 1/Renamed.md");
		await syncNow();
		expect((await listPages()).map((p) => p.name)).not.toContain("Renamed");
		expect((await pageByName("Linker"))!.markdown).toBe("See [[Renamed]].");
	});

	it("an image inserted by BookStack's editor (resized, linked to the full image), in a book named with & and ( ): Obsidian finds it", async () => {
		// a book named like a real one ("DIY & Handcrafting"), attachments next to the note
		const book = await bs<{ id: number }>("POST", "books", { name: "DIY & Tools (old)" });
		await bs("PUT", `shelves/${ids.shelf.id}`, { books: [ids.book.id, book.id] });
		await browser.executeObsidian(({ app }) => (app.vault as any).setConfig("attachmentFolderPath", "./_attachments"));
		const page = await bs<{ id: number }>("POST", "pages", { book_id: book.id, name: "Pinout", markdown: "placeholder" });
		const img = await uploadImage(page.id, "pinout.png");
		const scaled = img.url.replace(/\/([^/]+)$/, "/scaled-1680-/$1");
		await updatePage(page.id, { markdown: `[![pinout.png](${scaled})](${img.url})` });
		await syncNow();
		const note = "Shelf/DIY & Tools (old)/Pinout.md";
		const local = /^\[!\[pinout\.png\]\(([^)]+)\)\]\((.+)\)\n$/.exec(await read(note));
		expect(local?.[2]).toBe(img.url); // still clickable to the full image
		expect(await exists("Shelf/DIY & Tools (old)/_attachments/pinout.png")).toBe(true);
		// Obsidian's OWN link resolution (nothing decoded by the test): found, nothing unresolved
		await until(async () => {
			const links = await browser.executeObsidian(({ app }, p) => app.metadataCache.resolvedLinks[p] ?? {}, note);
			return Object.keys(links).includes("Shelf/DIY & Tools (old)/_attachments/pinout.png");
		}, "Obsidian resolves the image link");
		expect(await browser.executeObsidian(({ app }, p) => app.metadataCache.unresolvedLinks[p] ?? {}, note)).toEqual({});

		// a note as 1.0.2 wrote it ("&" as "%26": Obsidian could not find the image) is repaired by the next sync
		const oldTarget = "Shelf/DIY%20%26%20Tools%20%28old%29/_attachments/pinout.png";
		await browser.executeObsidian(
			async ({ app }, p, target, full) => {
				const e = (app as any).plugins.plugins["bookstack-sync"].syncState.getByPath(p);
				e.assets[0].token = `![pinout.png](${target})`;
				await app.vault.modify(app.vault.getFileByPath(p)!, `[![pinout.png](${target})](${full})\n`);
			},
			note,
			oldTarget,
			img.url,
		);
		await until(async () => {
			const u = await browser.executeObsidian(({ app }, p) => app.metadataCache.unresolvedLinks[p] ?? {}, note);
			return Object.keys(u).length === 1;
		}, "the old link is unresolved in Obsidian (the bug)");
		const remoteBefore = (await getPage(page.id)).markdown;
		await syncNow();
		expect(await read(note)).toBe(`[![pinout.png](Shelf/DIY%20&%20Tools%20%28old%29/_attachments/pinout.png)](${img.url})\n`);
		await until(async () => {
			const links = await browser.executeObsidian(({ app }, p) => app.metadataCache.resolvedLinks[p] ?? {}, note);
			return Object.keys(links).includes("Shelf/DIY & Tools (old)/_attachments/pinout.png");
		}, "Obsidian finds the image again");
		expect((await getPage(page.id)).markdown).toBe(remoteBefore); // BookStack unchanged
		expect(await notices()).toMatch(/1 image\/file link\(s\) repaired/);
	});

	it("BookStack edits are pulled; the note's own properties are kept", async () => {
		await browser.executeObsidian(async ({ app }) => {
			await app.fileManager.processFrontMatter(app.vault.getFileByPath("Shelf/Book A/Intro.md")!, (fm: Record<string, unknown>) => {
				fm.aliases = ["Start here"];
			});
		});
		const rev = (await getPage(ids.intro.id) as unknown as { revision_count: number }).revision_count;
		await syncNow();
		expect((await getPage(ids.intro.id) as unknown as { revision_count: number }).revision_count).toBe(rev); // a property edit sends nothing
		await updatePage(ids.intro.id, { markdown: "Edited in BookStack" });
		await syncNow();
		const text = await read("Shelf/Book A/Intro.md");
		expect(text).toContain("Edited in BookStack");
		expect(text).toContain("Start here");
		expect(text).toContain("topic/getting_started");
	});
});
