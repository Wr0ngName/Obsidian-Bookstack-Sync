/**
 * Everyday syncing in a real Obsidian: what the user does in the vault (Obsidian's own create,
 * rename, move, delete — with Obsidian updating links) and what BookStack really ends up with.
 */
import { expect } from "@wdio/globals";
import { BOOKSTACK_LINK, bs, getPage, listPages, pageByName, seed, updatePage, uploadImage, wipe } from "../support/bookstack";
import { browser } from "@wdio/globals";
import { create, exists, modify, read, rename, syncNow, trash, until } from "../support/obsidian";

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

	it("an image inserted by BookStack's editor (resized, linked to the full image) is downloaded and shown", async () => {
		const page = await bs<{ id: number }>("POST", "pages", { book_id: ids.book.id, name: "Pinout", markdown: "placeholder" });
		const img = await uploadImage(page.id, "pinout.png");
		const scaled = img.url.replace(/\/([^/]+)$/, "/scaled-1680-/$1");
		await updatePage(page.id, { markdown: `[![pinout.png](${scaled})](${img.url})` });
		await syncNow();
		const note = "Shelf/Book A/Pinout.md";
		const text = await read(note);
		const local = /^\[!\[pinout\.png\]\(([^)]+)\)\]\((.+)\)\n$/.exec(text);
		expect(local?.[2]).toBe(img.url); // still clickable to the full image
		// Obsidian itself resolves the embed to the downloaded file
		const target = await browser.executeObsidian(({ app }, p) => {
			const embed = app.metadataCache.getCache(p)?.embeds?.[0];
			return embed ? app.metadataCache.getFirstLinkpathDest(decodeURIComponent(embed.link), p)?.path : undefined;
		}, note);
		expect(target).toMatch(/pinout\.png$/);
		expect(await exists(target!)).toBe(true);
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
