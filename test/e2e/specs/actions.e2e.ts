/**
 * User actions no other test ran (found by listing the code lines no test executed): the first
 * start, the "last sync" report, changing the sync folder, resetting the sync state, removing a
 * role in the permissions dialog — clicked in a real Obsidian, desktop and phone.
 */
import { $, browser, expect } from "@wdio/globals";
import { bs, listPages, seed, wipe } from "../support/bookstack";
import { clickModalButton, clickWhenStill, modalText, notices, openNote, setSetting, syncNow, until } from "../support/obsidian";

type AnyApp = any;
let ids: Awaited<ReturnType<typeof seed>>;
let mainWindow = "";
let settingsWindow = "";

const settings = () => browser.executeObsidian(({ app }) => ({ ...(app as AnyApp).plugins.plugins["bookstack-sync"].settings }));
const report = () => browser.executeObsidian(({ app }) => (app as AnyApp).plugins.plugins["bookstack-sync"].lastReport as { errors: unknown[]; createdLocal: number; createdRemote: number; deletedLocal: number; deletedRemote: number } | null);

/** Restart the plugin (as Obsidian does at start), after its last save. */
async function restartPlugin(): Promise<void> {
	await browser.executeObsidian(async ({ app }) => {
		const plugins = (app as AnyApp).plugins;
		const instance = plugins.plugins["bookstack-sync"];
		await plugins.disablePlugin("bookstack-sync");
		await instance.saveChain;
		await plugins.enablePlugin("bookstack-sync");
	});
	await until(async () => (await browser.executeObsidian(({ app }) => !!(app as AnyApp).plugins.plugins["bookstack-sync"]?.syncState)) === true, "restarted");
}

/** The plugin's settings tab: its own window on desktop, the app's window on phones. */
async function openPluginSettings(): Promise<void> {
	mainWindow ||= await browser.getWindowHandle();
	const before = await browser.getWindowHandles();
	await browser.executeObsidian(({ app }) => {
		(app as AnyApp).setting.open();
		(app as AnyApp).setting.openTabById("bookstack-sync");
	});
	if (await browser.executeObsidian(({ obsidian }) => obsidian.Platform.isMobile)) settingsWindow = mainWindow;
	else {
		await browser.waitUntil(async () => (await browser.getWindowHandles()).length > before.length, { timeout: 10000 });
		settingsWindow = (await browser.getWindowHandles()).find((h) => !before.includes(h))!;
	}
	await browser.switchToWindow(settingsWindow);
	await $("button=Test").waitForDisplayed({ timeout: 10000 });
}
async function closeSettings(): Promise<void> {
	await browser.switchToWindow(mainWindow);
	await browser.executeObsidian(({ app }) => (app as AnyApp).setting.close());
}
const windowNotices = async () => (await browser.execute(() => [...document.querySelectorAll(".notice")].map((n) => n.textContent ?? ""))).join("\n");

/** Type into the sync folder field and leave it (the setting applies on "change"). */
async function typeSyncFolder(value: string): Promise<void> {
	const input = await $('input[placeholder="(vault root)"]');
	await input.scrollIntoView();
	await browser.execute(
		(el, v) => {
			(el as unknown as HTMLInputElement).value = v;
			el.dispatchEvent(new Event("change"));
		},
		input,
		value,
	);
}

describe("user actions (real Obsidian)", () => {
	before(async () => {
		await wipe();
		ids = await seed();
		await syncNow();
	});

	it("first start: the direction is asked and saved; with no shelf selected yet, it says what comes next", async () => {
		await setSetting("hasRunBefore", false);
		await restartPlugin();
		await until(async () => (await modalText()).includes("choose the sync direction"), "the first-start dialog");
		await clickModalButton("Pull only (BookStack → Obsidian)");
		await until(async () => (await modalText()) === "", "the dialog closes");
		expect(await settings()).toMatchObject({ syncDirection: "pull", hasRunBefore: true });

		// a first start with no shelf selected yet
		await setSetting("syncTargets", []);
		await setSetting("hasRunBefore", false);
		await restartPlugin();
		await until(async () => (await modalText()).includes("choose the sync direction"), "the first-start dialog");
		await clickModalButton("Both ways");
		await until(async () => /now select the shelves to sync in the plugin settings/.test(await notices()), "what comes next");
		expect(await settings()).toMatchObject({ syncDirection: "both", hasRunBefore: true });
		await setSetting("syncTargets", ["Shelf"]);
	});

	it("the last sync report: before any sync it says so; after one it lists what was done, long lists cut with a pointer to the console", async () => {
		await restartPlugin(); // no sync yet in this session
		await browser.executeObsidian(({ app }) => (app as AnyApp).commands.executeCommandById("bookstack-sync:show-last-report"));
		await until(async () => /no sync has run yet/.test(await notices()), "says no sync has run");
		// 201 notes where they cannot sync (directly in the shelf): more than the report lists
		await browser.executeObsidian(async ({ app }) => {
			for (let i = 0; i < 201; i++) await app.vault.create(`Shelf/Loose ${i}.md`, "x");
		});
		await syncNow();
		await browser.executeObsidian(({ app }) => (app as AnyApp).commands.executeCommandById("bookstack-sync:show-last-report"));
		await until(async () => (await modalText()).includes("Last BookStack sync"), "the report");
		const text = await modalText();
		expect(text).toContain("Summary");
		expect(text).toMatch(/pushed \d+, pulled \d+/);
		expect(text).toContain("Can't be synced where they are");
		expect(text).toContain("… 1 more (see console)");
		await browser.keys("Escape");
		await until(async () => (await modalText()) === "", "the report closes");
		await browser.executeObsidian(async ({ app }) => {
			for (let i = 0; i < 201; i++) await app.vault.adapter.remove(`Shelf/Loose ${i}.md`);
		});
	});

	it("settings: a sync folder that does not exist is refused (the field goes back); an existing one is applied; back to the vault root, nothing deleted", async () => {
		const pagesBefore = (await listPages()).map((p) => p.id).sort();
		await browser.executeObsidian(async ({ app }) => {
			if (!app.vault.getAbstractFileByPath("Other root")) await app.vault.createFolder("Other root");
		});
		await openPluginSettings();
		await typeSyncFolder("Nope");
		await until(async () => /Folder "Nope" does not exist in this vault/.test(await windowNotices()), "the folder is refused");
		expect(await browser.execute(() => (document.querySelector('input[placeholder="(vault root)"]') as HTMLInputElement).value)).toBe("");
		await typeSyncFolder("Other root");
		await browser.switchToWindow(mainWindow);
		await until(async () => (await settings()).syncRoot === "Other root", "the sync folder applied");
		await browser.switchToWindow(settingsWindow);
		await typeSyncFolder("");
		await browser.switchToWindow(mainWindow);
		await until(async () => (await settings()).syncRoot === "", "back to the vault root");
		await closeSettings();
		await syncNow();
		expect((await report())!.errors).toEqual([]);
		expect((await listPages()).map((p) => p.id).sort()).toEqual(pagesBefore);
	});

	it("Reset sync state: asked first; then the next sync pairs everything again, BookStack unchanged", async () => {
		const pagesBefore = (await listPages()).map((p) => p.id).sort();
		await openPluginSettings();
		const reset = await $("button=Reset");
		await reset.scrollIntoView();
		await clickWhenStill(reset);
		const confirm = $('//div[contains(concat(" ", @class, " "), " modal ") and .//h3[normalize-space()="Reset sync state?"]]//button[normalize-space()="Reset"]');
		await clickWhenStill(confirm);
		await browser.switchToWindow(mainWindow);
		await until(async () => (await browser.executeObsidian(({ app }) => (app as AnyApp).plugins.plugins["bookstack-sync"].syncState.size)) === 0, "the sync state reset");
		await closeSettings();
		await syncNow();
		const r = (await report())!;
		expect(r.errors).toEqual([]);
		expect([r.createdLocal, r.createdRemote, r.deletedLocal, r.deletedRemote]).toEqual([0, 0, 0, 0]);
		expect((await listPages()).map((p) => p.id).sort()).toEqual(pagesBefore);
		expect(await browser.executeObsidian(({ app }) => (app as AnyApp).plugins.plugins["bookstack-sync"].syncState.size)).toBeGreaterThan(0);
	});

	it("permissions dialog: a role set on the page removed and saved — BookStack no longer has it", async () => {
		const EDITOR = 2;
		await bs("PUT", `content-permissions/page/${ids.intro.id}`, {
			fallback_permissions: { inheriting: true },
			role_permissions: [{ role_id: EDITOR, view: true, create: false, update: false, delete: false }],
		});
		await openNote("Shelf/Book A/Intro.md");
		await browser.executeObsidian(({ app }) => (app as AnyApp).commands.executeCommandById("bookstack-sync:bookstack-permissions"));
		await until(async () => (await modalText()).includes("BookStack permissions"), "the permissions dialog");
		await until(async () => /Editor/.test(await modalText()), "the Editor row");
		await clickModalButton("Remove");
		await clickModalButton("Save");
		await until(async () => (await modalText()) === "", "the dialog closes after saving");
		const perms = await bs<{ role_permissions: { role_id: number }[] }>("GET", `content-permissions/page/${ids.intro.id}`);
		expect(perms.role_permissions.map((r) => r.role_id)).not.toContain(EDITOR);
	});
});
