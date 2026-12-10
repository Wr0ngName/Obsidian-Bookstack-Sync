/**
 * What the user sees in a real Obsidian: the note's status in the status bar, the warning for
 * a note that cannot sync, the permissions dialog, and the settings' "Move old Tags: lines".
 */
import { $, browser, expect } from "@wdio/globals";
import { seed, wipe } from "../support/bookstack";
import { buttonsOffScreen, clickModalButton, clickWhenStill, create, isMobile, modalText, notices, openNote, read, statusBar, syncNow, until } from "../support/obsidian";

describe("what the user sees (real Obsidian)", () => {
	before(async () => {
		await wipe();
		await seed();
		await syncNow();
	});

	it("the status bar tells where the open note stands (desktop: phones have no status bar)", async function () {
		if (await isMobile()) this.skip();
		await openNote("Shelf/Book A/Intro.md");
		await until(async () => (await statusBar()).includes("BookStack: synced"), "'synced' for a synced note");
		await create("Shelf/Book A/Draft.md", "not yet sent\n");
		await openNote("Shelf/Book A/Draft.md");
		await until(async () => (await statusBar()).includes("BookStack: not yet synced"), "'not yet synced' for a new note");
	});

	it("a note created where it can never sync is flagged right away, and in the status bar", async () => {
		await create("Shelf/Loose.md", "directly in a shelf\n");
		await until(async () => /"Loose\.md" will not be synced/.test(await notices()), "the warning notice");
		if (await isMobile()) return; // no status bar on phones: the notice is what tells
		await openNote("Shelf/Loose.md");
		await until(async () => (await statusBar()).includes("⚠ BookStack: not synced"), "'not synced' in the status bar");
	});

	it("the permissions dialog opens from the command, lists BookStack's roles, and cancels", async () => {
		await openNote("Shelf/Book A/Intro.md");
		await browser.executeObsidian(({ app }) => (app as any).commands.executeCommandById("bookstack-sync:bookstack-permissions"));
		await until(async () => (await modalText()).includes("BookStack permissions"), "the permissions dialog");
		await until(async () => /Editor/.test(await modalText()), "BookStack's roles loaded");
		expect(await buttonsOffScreen()).toEqual([]);
		await clickModalButton("Cancel");
		await until(async () => (await modalText()) === "", "the dialog closes");
	});

	it('"Move old Tags: lines into properties" asks with the count, then converts', async () => {
		const path = "Shelf/Book A/Old style.md";
		await create(path, "Body\n\nTags: #legacy_tag\n");
		const main = await browser.getWindowHandle();
		const before = await browser.getWindowHandles();
		await browser.executeObsidian(({ app }) => {
			(app as any).setting.open();
			(app as any).setting.openTabById("bookstack-sync");
		});
		// desktop: the settings open in their own window; mobile: in the app's window
		if (!(await isMobile())) {
			await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, { timeout: 10000 });
			await browser.switchToWindow((await browser.getWindowHandles()).find((h) => !before.includes(h))!);
		}
		const button = $("button=Check and convert…");
		await button.scrollIntoView();
		await clickWhenStill(button);
		// the confirmation opens in the window the user is in
		await until(async () => /1 note\(s\) end with the older "Tags: #…" line/.test(await browser.execute(() => document.body.textContent ?? "")), "the confirmation with the count");
		await clickModalButton("Move tags");
		await browser.switchToWindow(main);
		await until(async () => (await read(path)) === "---\ntags:\n  - legacy_tag\n---\nBody\n", "the note converted");
		await browser.executeObsidian(({ app }) => (app as any).setting.close());
	});
});
