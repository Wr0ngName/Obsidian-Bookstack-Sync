/**
 * Decisions an AUTOMATIC sync needs (mass deletion, conflict): the dialog opens right away,
 * everything else keeps syncing, the answer is applied only to exactly what was shown, a
 * "Cancel"/"Skip" is not asked again until it changes (or "Sync now"), and a held decision
 * stays visible in the status bar.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import BookStackSyncPlugin from "../../src/main";
import { BOOKSTACK_URL, makeClient, seedRemote, TOKEN_ID, TOKEN_SECRET, waitForBookStack, wipeBookStack } from "../support/harness";
import { App, notices, openedModals, Platform, TFile } from "../support/obsidian-mock";

const api = makeClient();
let app: App;
let plugin: BookStackSyncPlugin;
let seed: Awaited<ReturnType<typeof seedRemote>>;

type M = { constructor: { name: string }; isOpen: boolean; settle(v: unknown): void; close(): void };
const modals = () => openedModals as M[];
const openModal = () => modals().find((m) => m.isOpen);
const statusBar = () => (plugin as unknown as { statusBar: { text: string }[] }).statusBar[1].text;
const auto = () => (plugin as unknown as { scheduler: { runNow(): Promise<void> } }).scheduler.runNow();

async function until(cond: () => boolean | Promise<boolean>, ms = 30000): Promise<void> {
	const start = Date.now();
	while (!(await cond())) {
		if (Date.now() - start > ms) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 50));
	}
}
const quiet = () => new Promise((r) => setTimeout(r, 300));

async function start() {
	app = new App();
	plugin = new BookStackSyncPlugin(app as never, { id: "bookstack-sync", dir: ".obsidian/plugins/bookstack-sync", version: "t" } as never);
	(plugin as unknown as { data: unknown }).data = {
		baseUrl: BOOKSTACK_URL,
		apiTokenId: TOKEN_ID,
		apiTokenSecret: TOKEN_SECRET,
		syncMode: "live",
		debounceSec: 3600,
		pullIntervalSec: 3600,
		syncDirection: "both",
		hasRunBefore: true,
		logLevel: "error",
		syncTargets: ["Shelf"],
		deletionGuard: 2,
	};
	await plugin.onload();
	app.workspace.fireLayoutReady();
	await plugin.syncNow();
}

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(api);
	seed = await seedRemote(api, "Shelf");
	await api.createPage({ book_id: seed.book.id }, "Keep", "keep", []);
	await start();
	notices.length = 0;
	openedModals.length = 0;
});
afterEach(() => {
	Platform.isMobile = false;
	plugin?.onunload();
	(plugin as unknown as { unloadComponent(): void })?.unloadComponent();
});

/** delete the whole chapter folder + Intro: 3 items, above the threshold of 2 */
async function massDelete() {
	await app.vault.delete(app.vault.getAbstractFileByPath("Shelf/Book A/Chapter 1")!);
	await app.vault.delete(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md")!);
}
const pageNames = async () => (await api.listPages()).map((p) => p.name).sort();

describe("mass deletion found by an automatic sync", () => {
	it("opens the confirmation dialog right away; everything else is synced meanwhile; Delete applies it", async () => {
		await massDelete();
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Keep.md") as TFile, "edited meanwhile");
		await auto();
		await until(() => openModal() !== undefined);
		expect(openModal()!.constructor.name).toBe("ConfirmDeletionModal");
		// the rest was synced, the deletions were not, and the status bar says so
		expect((await api.getPageContent((await api.listPages()).find((p) => p.name === "Keep")!.id)).markdown).toBe("edited meanwhile");
		expect(await pageNames()).toEqual(["Details", "Intro", "Keep"]);
		expect(statusBar()).toMatch(/⚠/);
		expect((plugin as unknown as { lastReport: { skippedDeletions: number } }).lastReport.skippedDeletions).toBe(3);
		// another automatic sync while the dialog is open: no second dialog
		await auto();
		await quiet();
		expect(modals().filter((m) => m.isOpen)).toHaveLength(1);
		openModal()!.settle(true);
		await until(async () => (await pageNames()).join() === "Keep");
		expect(await api.listChapters()).toEqual([]);
		await until(() => !/⚠/.test(statusBar()));
	});

	it("Cancel: nothing deleted, not asked again by automatic syncs, still shown as waiting; asked again on Sync now", async () => {
		await massDelete();
		await auto();
		await until(() => openModal() !== undefined);
		openModal()!.settle(false);
		for (let i = 0; i < 3; i++) {
			await auto();
			await quiet();
		}
		expect(modals()).toHaveLength(1); // never re-opened
		expect(await pageNames()).toEqual(["Details", "Intro", "Keep"]);
		expect(statusBar()).toMatch(/⚠ 3/);
		expect((plugin as unknown as { lastReport: { skippedDeletions: number } }).lastReport.skippedDeletions).toBe(3);
		// "Sync now" asks again
		const run = plugin.syncNow();
		await until(() => openModal() !== undefined);
		expect(modals()).toHaveLength(2);
		openModal()!.close(); // Esc = keep everything
		await run;
		expect(await pageNames()).toEqual(["Details", "Intro", "Keep"]);
	});

	it("mobile (no status bar): Cancel says what now waits, and coming back to Obsidian reminds of it (at most every 30 min)", async () => {
		Platform.isMobile = true;
		await massDelete();
		await auto();
		await until(() => openModal() !== undefined);
		notices.length = 0;
		openModal()!.settle(false);
		await until(() => notices.length > 0);
		expect(notices).toEqual([
			'BookStack Sync: nothing was deleted — 3 deletion(s) wait for your confirmation; everything else keeps syncing. "Sync now" asks again.',
		]);
		// automatic syncs do not repeat it; coming back right away does not either
		notices.length = 0;
		await auto();
		await quiet();
		plugin.remindWaiting();
		expect(notices).toEqual([]);
		// coming back later: reminded, then quiet again for 30 minutes
		const later = Date.now() + 31 * 60 * 1000;
		plugin.remindWaiting(later);
		expect(notices).toEqual([
			'BookStack Sync: still waiting — 3 deletion(s) waiting for your confirmation — "Sync now" to decide, "Show last sync report" for details',
		]);
		plugin.remindWaiting(later + 60 * 1000);
		expect(notices).toHaveLength(1);
	});

	it("desktop: no extra notices (the status bar shows what waits); mobile with nothing waiting: no reminder", async () => {
		await massDelete();
		await auto();
		await until(() => openModal() !== undefined);
		notices.length = 0;
		openModal()!.settle(false);
		await quiet();
		plugin.remindWaiting(Date.now() + 60 * 60 * 1000);
		expect(notices).toEqual([]);
		expect(statusBar()).toMatch(/⚠ 3/);

		Platform.isMobile = true;
		const run = plugin.syncNow(); // asks again: Delete
		await until(() => openModal() !== undefined);
		openModal()!.settle(true);
		await run;
		await until(async () => (await pageNames()).join() === "Keep");
		await auto();
		notices.length = 0;
		plugin.remindWaiting(Date.now() + 60 * 60 * 1000);
		expect(notices).toEqual([]);
	});

	it("after Cancel, a different deletion list is asked about again", async () => {
		await massDelete();
		await auto();
		await until(() => openModal() !== undefined);
		openModal()!.settle(false);
		await app.vault.delete(app.vault.getAbstractFileByPath("Shelf/Book A/Keep.md")!);
		await auto();
		await until(() => openModal() !== undefined);
		expect(modals()).toHaveLength(2);
	});

	it("confirmed, but the list changed before it was applied: nothing deleted, asked again with the new list", async () => {
		await massDelete();
		await auto();
		await until(() => openModal() !== undefined);
		const dialog = openModal()!;
		// meanwhile another note is deleted: the list shown is no longer what would be deleted
		await app.vault.delete(app.vault.getAbstractFileByPath("Shelf/Book A/Keep.md")!);
		dialog.settle(true);
		await until(() => modals().length === 2 && openModal() !== undefined);
		expect(await pageNames()).toEqual(["Details", "Intro", "Keep"]);
		openModal()!.settle(true);
		await until(async () => (await pageNames()).length === 0);
	});
});

describe("conflict found by an automatic sync", () => {
	async function conflict() {
		await api.updatePage(seed.p1.id, { markdown: "remote side" });
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile, "local side");
	}

	it("Skip: not asked again by automatic syncs, shown as waiting; asked again when either side changes", async () => {
		await conflict();
		await auto();
		await until(() => openModal() !== undefined);
		expect(openModal()!.constructor.name).toBe("ConflictModal");
		openModal()!.settle({ resolution: "skip", applyToAll: false });
		for (let i = 0; i < 2; i++) {
			await auto();
			await quiet();
		}
		expect(modals()).toHaveLength(1);
		expect(statusBar()).toMatch(/⚠/);
		expect(app.vault.text("Shelf/Book A/Intro.md")).toBe("local side");
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile, "local side, edited again");
		await auto();
		await until(() => modals().length === 2);
		openModal()!.settle({ resolution: "local", applyToAll: false });
		await until(async () => (await api.getPageContent(seed.p1.id)).markdown === "local side, edited again");
	});

	it("mobile (no status bar): Skip says what now waits", async () => {
		Platform.isMobile = true;
		await conflict();
		await auto();
		await until(() => openModal() !== undefined);
		notices.length = 0;
		openModal()!.settle({ resolution: "skip", applyToAll: false });
		await until(() => notices.length > 0);
		expect(notices).toEqual([
			'BookStack Sync: 1 conflict(s) skipped — those notes stay as they are on both sides and are not synced until you choose. "Sync now" asks again.',
		]);
	});

	it("an answer is not applied if the note changed while the dialog was open: asked again", async () => {
		await conflict();
		await auto();
		await until(() => openModal() !== undefined);
		const dialog = openModal()!;
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile, "typed while the dialog was open");
		dialog.settle({ resolution: "remote", applyToAll: false });
		await until(() => modals().length === 2 && openModal() !== undefined);
		expect(app.vault.text("Shelf/Book A/Intro.md")).toBe("typed while the dialog was open"); // not overwritten
		openModal()!.close();
	});
});
