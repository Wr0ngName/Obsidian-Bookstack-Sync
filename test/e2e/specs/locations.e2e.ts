/**
 * Shelves placed anywhere in the vault ("Location", optional) and the mark on synced shelf
 * folders in the file explorer — in a real Obsidian, desktop and phone, against BookStack.
 * Two shelves: "Shelf" (moved around) and "Home" (stays in the sync folder, the vault root).
 */
import { $, browser, expect } from "@wdio/globals";
import { bs, createBook, createPage, createShelf, getPage, listPages, seed, wipe } from "../support/bookstack";
import { create, exists, modify, notices, rename, setSetting, syncNow, until } from "../support/obsidian";
import { closeSettings, fieldOf, inMainWindow, openPluginSettings, settingsNotices, typeInto } from "../support/settings";

type AnyApp = any;
let ids: Awaited<ReturnType<typeof seed>>;
let homeBook: { id: number };
let pagesBefore: number[];

const settings = () =>
	browser.executeObsidian(({ app }) => JSON.parse(JSON.stringify((app as AnyApp).plugins.plugins["bookstack-sync"].settings)) as Record<string, any>);
const report = () => browser.executeObsidian(({ app }) => (app as AnyApp).plugins.plugins["bookstack-sync"].lastReport as Record<string, any>);
const pageIds = async () => (await listPages()).map((p) => p.id).sort((a, b) => a - b);

/** Nothing done either way, no error: the sync saw everything where it was. */
async function syncChangesNothing(): Promise<void> {
	await syncNow();
	const r = await report();
	expect(r.errors).toEqual([]);
	expect([r.pushed, r.pulled, r.createdLocal, r.createdRemote, r.deletedLocal, r.deletedRemote, r.renamedOrMoved]).toEqual([0, 0, 0, 0, 0, 0, 0]);
	expect(await pageIds()).toEqual(pagesBefore);
}

/**
 * Does the file explorer show the shelf mark on this folder? Looked at as a user does: the
 * sidebar opened (on phones a drawer, whose rows exist only while it is open), the folder revealed.
 */
const marked = (path: string) =>
	browser.executeObsidian(async ({ app }, p) => {
		const folder = app.vault.getAbstractFileByPath(p);
		const leaf = app.workspace.getLeavesOfType("file-explorer")[0];
		if (!folder || !leaf) return null;
		(app.workspace as AnyApp).leftSplit.expand();
		(leaf.view as AnyApp).revealInFolder(folder);
		await new Promise((r) => setTimeout(r, 300));
		const el = document.querySelector(`.nav-folder-title[data-path=${JSON.stringify(p)}] .nav-folder-title-content`);
		if (!el) return null;
		const after = getComputedStyle(el, "::after");
		const icon = after.getPropertyValue("mask-image") || after.getPropertyValue("-webkit-mask-image");
		return after.content === '""' && icon.includes("data:image/svg");
	}, path);

describe("shelves anywhere in the vault (real Obsidian)", () => {
	before(async () => {
		await wipe();
		ids = await seed();
		homeBook = await createBook("Home book");
		await createShelf("Home", [homeBook.id]);
		await createPage({ book_id: homeBook.id }, "Recipes", "Pancakes");
		await setSetting("syncTargets", ["Shelf", "Home"]);
		await syncNow();
		expect((await report()).errors).toEqual([]);
		pagesBefore = await pageIds();
		await create("Work/Projects/readme.md", "Not a shelf\n");
		await create("Archive/readme.md", "Not a shelf\n");
	});

	it("the file explorer marks each synced shelf folder, and nothing else", async () => {
		expect(await marked("Shelf")).toBe(true);
		expect(await marked("Home")).toBe(true);
		expect(await marked("Work")).toBe(false);
		expect(await marked("Shelf/Book A")).toBe(false);
		await setSetting("syncTargets", ["Home"]); // unselected: no mark
		expect(await marked("Shelf")).toBe(false);
		await setSetting("syncTargets", ["Shelf", "Home"]);
		expect(await marked("Shelf")).toBe(true);
	});

	it("the settings show the shelves as they are when opened: a folder created since, a shelf selected since (with its Location)", async () => {
		await create("Later/Book/Note.md", "Created after start\n");
		await setSetting("syncTargets", ["Shelf", "Home", "Later"]);
		await openPluginSettings();
		await until(async () => (await $("body").getText()).includes('Location of "Later"'), "the new shelf listed, with its Location");
		expect(await $("body").getText()).toContain('Location of "Shelf"');
		// changed while the settings are open: the list follows
		await inMainWindow(() => setSetting("syncTargets", ["Shelf", "Home"]));
		await until(async () => !(await $("body").getText()).includes('Location of "Later"'), "the unselected shelf's Location gone");
		await closeSettings();
		await browser.executeObsidian(async ({ app }) => app.fileManager.trashFile(app.vault.getAbstractFileByPath("Later")!));
	});

	it("Location in the settings: refused if missing or inside another shelf; otherwise the folder moves there and keeps syncing as before", async () => {
		await openPluginSettings();
		const field = fieldOf('Location of "Shelf"');
		await typeInto(field, "Nope");
		await until(async () => /Folder "Nope" does not exist in this vault/.test(await settingsNotices()), "a missing folder refused");
		await typeInto(field, "Home/Home book");
		await until(async () => /inside the folder of shelf "Home"/.test(await settingsNotices()), "a folder inside another shelf refused");
		expect(await inMainWindow(async () => (await settings()).shelfFolders)).toEqual({});
		await typeInto(field, "Work/Projects");
		await inMainWindow(() => until(async () => (await settings()).shelfFolders.Shelf === "Work/Projects", "the location applied"));
		await closeSettings();
		expect(await exists("Work/Projects/Shelf/Book A/Intro.md")).toBe(true);
		expect(await exists("Shelf")).toBe(false);
		expect(await marked("Work/Projects/Shelf")).toBe(true);
		await syncChangesNothing();
		// and it syncs from there
		await modify("Work/Projects/Shelf/Book A/Intro.md", "Edited in its new place\n");
		await syncNow();
		expect((await report()).pushed).toBe(1);
		expect((await bs<{ markdown: string }>("GET", `pages/${ids.intro.id}`)).markdown).toContain("Edited in its new place");
	});

	it("moving the shelf folder in the file explorer: followed, said, nothing changes in BookStack", async () => {
		await rename("Work/Projects/Shelf", "Archive/Shelf");
		await until(async () => (await settings()).shelfFolders.Shelf === "Archive", "the move followed");
		expect(await notices()).toMatch(/shelf "Shelf" now syncs from "Archive\/Shelf"/);
		expect(await marked("Archive/Shelf")).toBe(true);
		await syncChangesNothing();
	});

	it("renaming a folder that holds it: followed, nothing changes in BookStack", async () => {
		await rename("Archive", "Old archive");
		await until(async () => (await settings()).shelfFolders.Shelf === "Old archive", "the move followed");
		await syncChangesNothing();
	});

	it("renaming the shelf folder where it is: the shelf is renamed in BookStack, the folder stays there", async () => {
		await rename("Old archive/Shelf", "Old archive/Team");
		await until(async () => (await settings()).syncTargets.includes("Team"), "the shelf renamed");
		expect((await settings()).shelfFolders).toEqual({ Team: "Old archive" });
		await syncNow();
		const r = await report();
		expect(r.errors).toEqual([]);
		expect([r.deletedLocal, r.deletedRemote, r.createdRemote]).toEqual([0, 0, 0]);
		expect((await bs<{ name: string }>("GET", `shelves/${ids.shelf.id}`)).name).toBe("Team");
		expect(await pageIds()).toEqual(pagesBefore);
	});

	it("a note moved from a shelf placed elsewhere into one in the sync folder: the same page changes book", async () => {
		await rename("Old archive/Team/Book A/Intro.md", "Home/Home book/Intro.md");
		await syncNow();
		expect((await report()).errors).toEqual([]);
		expect((await getPage(ids.intro.id)).book_id).toBe(homeBook.id);
		expect(await pageIds()).toEqual(pagesBefore);
	});

	it("the shelf renamed in BookStack: its folder is renamed where it is", async () => {
		await bs("PUT", `shelves/${ids.shelf.id}`, { name: "Team two" });
		await syncNow();
		expect((await report()).errors).toEqual([]);
		expect(await exists("Old archive/Team two/Book A/Chapter 1/Details.md")).toBe(true);
		expect((await settings()).shelfFolders).toEqual({ "Team two": "Old archive" });
		expect(await marked("Old archive/Team two")).toBe(true);
		expect(await pageIds()).toEqual(pagesBefore);
	});

	it("a shelf folder moved into another shelf: the sync stops and says why; moved back, it goes on, nothing deleted", async () => {
		await rename("Old archive/Team two", "Home/Team two");
		await until(async () => (await settings()).shelfFolders["Team two"] === "Home", "the move followed");
		await syncNow();
		expect(await notices()).toMatch(/the folder of shelf "Team two" \(Home\/Team two\) is inside the folder of shelf "Home"/);
		expect(await pageIds()).toEqual(pagesBefore);
		await rename("Home/Team two", "Old archive/Team two");
		await until(async () => (await settings()).shelfFolders["Team two"] === "Old archive", "moved back");
		await syncChangesNothing();
	});

	it("its location missing (e.g. data.json from another device): nothing synced, said, nothing deleted", async () => {
		await setSetting("shelfFolders", { "Team two": "Gone" });
		await syncNow();
		expect(await notices()).toMatch(/folder "Gone" \(where shelf "Team two" is\) not found — nothing was synced/);
		expect(await pageIds()).toEqual(pagesBefore);
		await setSetting("shelfFolders", { "Team two": "Old archive" });
		await syncChangesNothing();
	});

	it("an empty Location: the shelf folder goes back into the sync folder", async () => {
		await openPluginSettings();
		await typeInto(fieldOf('Location of "Team two"'), "");
		await inMainWindow(() => until(async () => (await settings()).shelfFolders["Team two"] === undefined, "back in the sync folder"));
		await closeSettings();
		expect(await exists("Team two/Book A/Chapter 1/Details.md")).toBe(true);
		expect(await marked("Team two")).toBe(true);
		await syncChangesNothing();
	});
});
