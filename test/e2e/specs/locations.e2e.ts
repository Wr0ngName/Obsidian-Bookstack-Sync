/**
 * Shelves placed anywhere in the vault ("Location", optional) and the mark on synced shelf
 * folders in the file explorer — in a real Obsidian, desktop and phone, against BookStack.
 * Two shelves: "Shelf" (moved around, renamed "Team", then "Team two") and "Home" (in the sync
 * folder). Each step starts from where the previous one left the vault, as a user's would.
 */
import { $, browser, expect } from "@wdio/globals";
import { bs, createBook, createPage, createShelf, getPage, listPages, pageByName, seed, wipe } from "../support/bookstack";
import {
	clickModalButton,
	create,
	exists,
	finishSync,
	isMobile,
	lastReport,
	modalText,
	modify,
	notices,
	pluginSettings,
	rename,
	restartPlugin,
	setSetting,
	startSyncNow,
	syncNow,
	trash,
	until,
} from "../support/obsidian";
import { closeSettings, fieldOf, inMainWindow, openPluginSettings, settingsNotices, typeInto } from "../support/settings";

type AnyApp = any;
let ids: Awaited<ReturnType<typeof seed>>;
let homeBook: { id: number };
let pagesBefore: number[];

const pageIds = async () => (await listPages()).map((p) => p.id).sort((a, b) => a - b);
const SYNC_FOLDER = 'input[placeholder="(vault root)"]';

/** Nothing done either way, no error: the sync saw everything where it was. */
async function syncChangesNothing(): Promise<void> {
	await syncNow();
	const r = await lastReport();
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
		expect((await lastReport()).errors).toEqual([]);
		pagesBefore = await pageIds();
		await create("Work/Projects/readme.md", "Not a shelf\n");
		await create("Archive/readme.md", "Not a shelf\n");
		await create("Inbox/Loose idea.md", "Written outside the shelves\n");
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

	it("the settings show the shelves as they are: a folder created since, a shelf selected since (with its Location), also while open", async () => {
		await create("Later/Book/Note.md", "Created after start\n");
		await setSetting("syncTargets", ["Shelf", "Home", "Later"]);
		await openPluginSettings();
		await until(async () => (await $("body").getText()).includes('Location of "Later"'), "the new shelf listed, with its Location");
		expect(await $("body").getText()).toContain('Location of "Shelf"');
		await inMainWindow(() => setSetting("syncTargets", ["Shelf", "Home"]));
		await until(async () => !(await $("body").getText()).includes('Location of "Later"'), "the unselected shelf's Location gone");
		await closeSettings();
		await trash("Later");
	});

	it("Location, typed in the settings: refused if missing or inside another shelf; otherwise the folder moves there and keeps syncing as before", async () => {
		await openPluginSettings();
		const field = fieldOf('Location of "Shelf"');
		await typeInto(field, "Nope");
		await until(async () => /Folder "Nope" does not exist in this vault/.test(await settingsNotices()), "a missing folder refused");
		await typeInto(field, "Home/Home book");
		await until(async () => /inside the folder of shelf "Home"/.test(await settingsNotices()), "a folder inside another shelf refused");
		expect(await inMainWindow(async () => (await pluginSettings()).shelfFolders)).toEqual({});
		await typeInto(field, "Work/Projects");
		await inMainWindow(() => until(async () => (await pluginSettings()).shelfFolders.Shelf === "Work/Projects", "the location applied"));
		await closeSettings();
		expect(await exists("Work/Projects/Shelf/Book A/Intro.md")).toBe(true);
		expect(await exists("Shelf")).toBe(false);
		expect(await marked("Work/Projects/Shelf")).toBe(true);
		await syncChangesNothing();
		await modify("Work/Projects/Shelf/Book A/Intro.md", "Edited in its new place\n");
		await syncNow();
		expect((await lastReport()).pushed).toBe(1);
		expect((await bs<{ markdown: string }>("GET", `pages/${ids.intro.id}`)).markdown).toContain("Edited in its new place");
	});

	it("moving the shelf folder in the file explorer: followed, said, nothing changes in BookStack", async () => {
		await rename("Work/Projects/Shelf", "Archive/Shelf");
		await until(async () => (await pluginSettings()).shelfFolders.Shelf === "Archive", "the move followed");
		expect(await notices()).toMatch(/shelf "Shelf" now syncs from "Archive\/Shelf"/);
		expect(await marked("Archive/Shelf")).toBe(true);
		await syncChangesNothing();
	});

	it("renaming a folder that holds it: followed, nothing changes in BookStack", async () => {
		await rename("Archive", "Old archive");
		await until(async () => (await pluginSettings()).shelfFolders.Shelf === "Old archive", "the move followed");
		await syncChangesNothing();
	});

	it("a note written in a shelf placed elsewhere becomes a page of its book; deleted, its page goes", async () => {
		await create("Old archive/Shelf/Book A/Fresh.md", "Written in its new place\n");
		await syncNow();
		const page = (await pageByName("Fresh"))!;
		expect(page.book_id).toBe(ids.book.id);
		await trash("Old archive/Shelf/Book A/Fresh.md");
		await syncNow();
		const r = await lastReport();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(1);
		expect(await pageIds()).toEqual(pagesBefore);
	});

	it("a note moved in from a folder that is not a shelf becomes a page; moved out again, its page goes and the note stays", async () => {
		await rename("Inbox/Loose idea.md", "Old archive/Shelf/Book A/Loose idea.md");
		await syncNow();
		expect((await pageByName("Loose idea"))!.book_id).toBe(ids.book.id);
		await rename("Old archive/Shelf/Book A/Loose idea.md", "Inbox/Loose idea.md");
		await syncNow();
		expect((await lastReport()).deletedRemote).toBe(1);
		expect(await pageIds()).toEqual(pagesBefore);
		expect(await exists("Inbox/Loose idea.md")).toBe(true);
	});

	it("Live mode: an edit in a shelf placed elsewhere is sent by itself", async () => {
		await setSetting("debounceSec", 1);
		await setSetting("syncMode", "live");
		try {
			await modify("Old archive/Shelf/Book A/Intro.md", "Sent by Live mode\n");
			await until(async () => (await bs<{ markdown: string }>("GET", `pages/${ids.intro.id}`)).markdown.includes("Sent by Live mode"), "the edit sent", 30000);
		} finally {
			await setSetting("syncMode", "manual");
		}
	});

	it("after a restart of Obsidian (the plugin reloaded): still synced from where it is, still marked", async () => {
		await restartPlugin();
		expect((await pluginSettings()).shelfFolders).toEqual({ Shelf: "Old archive" });
		expect(await marked("Old archive/Shelf")).toBe(true);
		await syncChangesNothing();
	});

	it("renaming the shelf folder where it is: the shelf is renamed in BookStack, the folder stays there", async () => {
		await rename("Old archive/Shelf", "Old archive/Team");
		await until(async () => (await pluginSettings()).syncTargets.includes("Team"), "the shelf renamed");
		expect((await pluginSettings()).shelfFolders).toEqual({ Team: "Old archive" });
		await syncNow();
		const r = await lastReport();
		expect(r.errors).toEqual([]);
		expect([r.deletedLocal, r.deletedRemote, r.createdRemote]).toEqual([0, 0, 0]);
		expect((await bs<{ name: string }>("GET", `shelves/${ids.shelf.id}`)).name).toBe("Team");
		expect(await pageIds()).toEqual(pagesBefore);
	});

	it("a note moved from a shelf placed elsewhere into one in the sync folder: the same page changes book", async () => {
		await rename("Old archive/Team/Book A/Intro.md", "Home/Home book/Intro.md");
		await syncNow();
		expect((await lastReport()).errors).toEqual([]);
		expect((await getPage(ids.intro.id)).book_id).toBe(homeBook.id);
		expect(await pageIds()).toEqual(pagesBefore);
	});

	it("the shelf renamed in BookStack: its folder is renamed where it is", async () => {
		await bs("PUT", `shelves/${ids.shelf.id}`, { name: "Team two" });
		await syncNow();
		expect((await lastReport()).errors).toEqual([]);
		expect(await exists("Old archive/Team two/Book A/Chapter 1/Details.md")).toBe(true);
		expect((await pluginSettings()).shelfFolders).toEqual({ "Team two": "Old archive" });
		expect(await marked("Old archive/Team two")).toBe(true);
		expect(await pageIds()).toEqual(pagesBefore);
	});

	it("a shelf folder moved into another shelf: the sync stops and says why; moved back, it goes on, nothing deleted", async () => {
		await rename("Old archive/Team two", "Home/Team two");
		await until(async () => (await pluginSettings()).shelfFolders["Team two"] === "Home", "the move followed");
		await syncNow();
		expect(await notices()).toMatch(/the folder of shelf "Team two" \(Home\/Team two\) is inside the folder of shelf "Home"/);
		expect(await pageIds()).toEqual(pagesBefore);
		await rename("Home/Team two", "Old archive/Team two");
		await until(async () => (await pluginSettings()).shelfFolders["Team two"] === "Old archive", "moved back");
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

	it("the sync folder and a shelf placed inside it move together (one rename): both followed, nothing changes in BookStack", async () => {
		// "Home" into a new sync folder "Wiki", "Team two" placed in "Wiki/Archive"
		await create("Wiki/Archive/readme.md", "x\n");
		await rename("Home", "Wiki/Home");
		await until(async () => (await pluginSettings()).shelfFolders.Home === "Wiki", "Home followed");
		await openPluginSettings();
		await typeInto(SYNC_FOLDER, "Wiki");
		await inMainWindow(() => until(async () => (await pluginSettings()).syncRoot === "Wiki", "the sync folder set"));
		expect(await inMainWindow(async () => (await pluginSettings()).shelfFolders)).toEqual({ "Team two": "Old archive" }); // Home: in the sync folder
		await typeInto(fieldOf('Location of "Team two"'), "Wiki/Archive");
		await inMainWindow(() => until(async () => (await pluginSettings()).shelfFolders["Team two"] === "Wiki/Archive", "placed"));
		await closeSettings();
		await syncChangesNothing();
		await rename("Wiki", "Knowledge");
		await until(async () => (await pluginSettings()).syncRoot === "Knowledge", "the sync folder followed");
		expect((await pluginSettings()).shelfFolders).toEqual({ "Team two": "Knowledge/Archive" });
		expect(await marked("Knowledge/Archive/Team two")).toBe(true);
		expect(await marked("Knowledge/Home")).toBe(true);
		await syncChangesNothing();
	});

	it("an empty Location: the shelf folder goes back into the sync folder", async () => {
		await openPluginSettings();
		await typeInto(fieldOf('Location of "Team two"'), "");
		await inMainWindow(() => until(async () => (await pluginSettings()).shelfFolders["Team two"] === undefined, "back in the sync folder"));
		await closeSettings();
		expect(await exists("Knowledge/Team two/Book A/Chapter 1/Details.md")).toBe(true);
		expect(await marked("Knowledge/Team two")).toBe(true);
		await syncChangesNothing();
	});

	it("a pop-out window with a file explorer shows the mark too (desktop)", async () => {
		if (await isMobile()) return; // no pop-out windows on phones
		const shown = await browser.executeObsidian(async ({ app }) => {
			const leaf = (app.workspace as AnyApp).openPopoutLeaf();
			await leaf.setViewState({ type: "file-explorer" });
			await new Promise((r) => setTimeout(r, 500));
			const rule = leaf.view.containerEl.ownerDocument.getElementById("bookstack-sync-shelf-marker")?.textContent ?? "";
			leaf.detach();
			return rule;
		});
		expect(shown).toContain('[data-path="Knowledge/Team two"]');
		expect(shown).toContain('[data-path="Knowledge/Home"]');
	});

	it("a shelf placed elsewhere whose folder is deleted: asked first (a whole shelf); confirmed, it goes from BookStack", async () => {
		await openPluginSettings();
		await typeInto(fieldOf('Location of "Team two"'), "Old archive");
		await inMainWindow(() => until(async () => (await pluginSettings()).shelfFolders["Team two"] === "Old archive", "placed again"));
		await closeSettings();
		await trash("Old archive/Team two");
		await startSyncNow();
		await until(async () => /Team two/.test(await modalText()), "the deletion asked first");
		await clickModalButton("Delete");
		await finishSync();
		expect((await lastReport()).errors).toEqual([]);
		const left = await pageIds();
		expect(left).not.toContain(ids.details.id);
		expect(left).toContain(ids.intro.id); // moved to Home earlier: not part of that shelf any more
		expect((await bs<{ data: { name: string }[] }>("GET", "shelves")).data.map((s) => s.name)).not.toContain("Team two");
	});
});
