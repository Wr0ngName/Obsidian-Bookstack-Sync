/** Driving the real Obsidian the way a user would (its own APIs, its own UI). */
import { $, browser } from "@wdio/globals";

type ChainablePromiseElement = ReturnType<typeof $>;

type AnyApp = any; // Obsidian's App, with the internal parts tests need

/** Obsidian's mobile mode (the mobile app, or desktop emulating it) */
export const isMobile = () => browser.executeObsidian(({ obsidian }) => obsidian.Platform.isMobile);

/** "Sync now" (manual sync: may open dialogs, so do not use it when one is expected). */
export const syncNow = () =>
	browser.executeObsidian(async ({ app }) => {
		await (app as AnyApp).plugins.plugins["bookstack-sync"].syncNow();
	});

/**
 * Start "Sync now" without waiting for it: WebDriver runs one command at a time, so a test that
 * must answer a dialog cannot wait inside the command. `finishSync` waits for it afterwards.
 */
export const startSyncNow = () =>
	browser.executeObsidian(({ app }) => {
		(window as AnyApp).__e2eSync = (app as AnyApp).plugins.plugins["bookstack-sync"].syncNow();
	});
export const finishSync = () =>
	browser.executeObsidian(async () => {
		await (window as AnyApp).__e2eSync;
	});

/** What the periodic / after-edit sync does (never blocks on a dialog). */
export const backgroundSync = () =>
	browser.executeObsidian(async ({ app }) => {
		await (app as AnyApp).plugins.plugins["bookstack-sync"].scheduler.runNow();
	});

export const read = (path: string) => browser.executeObsidian(({ app }, p) => app.vault.adapter.read(p), path);
export const exists = (path: string) => browser.executeObsidian(({ app }, p) => app.vault.adapter.exists(p), path);

export const create = (path: string, text: string) =>
	browser.executeObsidian(
		async ({ app }, p, t) => {
			const dir = p.split("/").slice(0, -1).join("/");
			if (dir && !app.vault.getAbstractFileByPath(dir)) await app.vault.createFolder(dir);
			await app.vault.create(p, t);
		},
		path,
		text,
	);

export const modify = (path: string, text: string) =>
	browser.executeObsidian(async ({ app }, p, t) => {
		await app.vault.modify(app.vault.getFileByPath(p)!, t);
	}, path, text);

/** Rename / move like the file explorer does (Obsidian updates links to it). */
export const rename = (from: string, to: string) =>
	browser.executeObsidian(async ({ app }, f, t) => {
		await app.fileManager.renameFile(app.vault.getAbstractFileByPath(f)!, t);
	}, from, to);

/** Delete like the user does (follows the "Deleted files" setting). */
export const trash = (path: string) =>
	browser.executeObsidian(async ({ app }, p) => {
		await app.fileManager.trashFile(app.vault.getAbstractFileByPath(p)!);
	}, path);

export const openNote = (path: string) =>
	browser.executeObsidian(async ({ app }, p) => {
		await app.workspace.getLeaf(false).openFile(app.vault.getFileByPath(p)!);
	}, path);

export const setSetting = (key: string, value: unknown) =>
	browser.executeObsidian(async ({ app }, k, v) => {
		const plugin = (app as AnyApp).plugins.plugins["bookstack-sync"];
		plugin.settings[k] = v;
		await plugin.saveSettings();
	}, key, value);

export const notices = () => browser.executeObsidian(() => [...document.querySelectorAll(".notice")].map((n) => n.textContent ?? "").join("\n"));
export const statusBar = () =>
	browser.executeObsidian(() => [...document.querySelectorAll(".status-bar-item")].map((n) => n.textContent ?? "").join(" | "));

/** The open modal in the main window (title + text), or "" */
export const modalText = () => browser.executeObsidian(() => document.querySelector(".modal")?.textContent ?? "");

/**
 * Buttons of open dialogs cut off at the sides of the screen (a dialog scrolls vertically, but
 * a button pushed past the left/right edge of a phone screen cannot be reached).
 */
export const buttonsOffScreen = () =>
	browser.execute(() =>
		[...document.querySelectorAll(".modal button")]
			.filter((b) => {
				const r = b.getBoundingClientRect();
				return r.left < 0 || r.right > document.documentElement.clientWidth;
			})
			.map((b) => b.textContent ?? ""),
	);

/** Click a button by its text inside an open dialog of the current window (the settings are a dialog too). */
export async function clickModalButton(text: string): Promise<void> {
	await clickWhenStill($(`//div[contains(concat(" ", @class, " "), " modal ")]//button[normalize-space()="${text}"]`));
}

/** On phones dialogs and settings slide in: tap once the element stopped moving, as a person does. */
export async function clickWhenStill(el: ChainablePromiseElement): Promise<void> {
	await el.waitForDisplayed({ timeout: 10000 });
	let last = "";
	await browser.waitUntil(
		async () => {
			const now = JSON.stringify(await el.getLocation());
			const still = now === last;
			last = now;
			return still;
		},
		{ timeout: 10000, interval: 250, timeoutMsg: `${el.selector} kept moving` },
	);
	await el.click();
}

/** Wait until `fn` is true (polling), failing with `what`. */
export async function until(fn: () => Promise<boolean>, what: string, timeout = 20000): Promise<void> {
	await browser.waitUntil(fn, { timeout, interval: 300, timeoutMsg: `timed out waiting for: ${what}` });
}

/** The plugin's report of its last sync (what "Show last sync report" lists). */
export interface Report {
	pushed: number;
	pulled: number;
	createdLocal: number;
	createdRemote: number;
	deletedLocal: number;
	deletedRemote: number;
	renamedOrMoved: number;
	downloaded: number;
	repairedLinks: number;
	conflicts: number;
	skippedDeletions: number;
	errors: { path: string; message: string }[];
	warnings: string[];
	refused: { path: string; op: string; held?: boolean }[];
	notSynced: { path: string; reason: string }[];
}
export const lastReport = () =>
	browser.executeObsidian(({ app }) => JSON.parse(JSON.stringify((app as AnyApp).plugins.plugins["bookstack-sync"].lastReport)) as Report);

/** The plugin's settings as they are now (a copy). */
export const pluginSettings = () =>
	browser.executeObsidian(({ app }) => JSON.parse(JSON.stringify((app as AnyApp).plugins.plugins["bookstack-sync"].settings)) as Record<string, AnyApp>);

/** Restart the plugin as Obsidian does at start (after its last save), with its saved settings and sync data. */
export async function restartPlugin(): Promise<void> {
	await browser.executeObsidian(async ({ app }) => {
		const plugins = (app as AnyApp).plugins;
		const instance = plugins.plugins["bookstack-sync"];
		await plugins.disablePlugin("bookstack-sync");
		await instance.saveChain;
		await plugins.enablePlugin("bookstack-sync");
	});
	await until(async () => (await browser.executeObsidian(({ app }) => !!(app as AnyApp).plugins.plugins["bookstack-sync"]?.syncState)) === true, "restarted");
}
