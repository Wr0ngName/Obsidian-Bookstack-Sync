/**
 * Sync folder through the real plugin class (Obsidian mock + docker BookStack):
 * events, folder renames/moves in both event orders, missing folder, settings validation.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import BookStackSyncPlugin from "../../src/main";
import { BOOKSTACK_URL, makeClient, seedRemote, TOKEN_ID, TOKEN_SECRET, waitForBookStack, wipeBookStack } from "../support/harness";
import { App, Menu, notices, openedModals, TFile } from "../support/obsidian-mock";

const MANIFEST = { id: "bookstack-sync", dir: ".obsidian/plugins/bookstack-sync", version: "test" };
const api = makeClient();
let app: App;
let plugin: BookStackSyncPlugin;

function settings(extra: Record<string, unknown> = {}) {
	return {
		baseUrl: BOOKSTACK_URL,
		apiTokenId: TOKEN_ID,
		apiTokenSecret: TOKEN_SECRET,
		syncMode: "manual",
		syncDirection: "both",
		hasRunBefore: true,
		logLevel: "error",
		syncTargets: ["Shelf"],
		syncRoot: "BookStack",
		...extra,
	};
}

async function start(data: unknown): Promise<void> {
	app = new App();
	plugin = new BookStackSyncPlugin(app as never, MANIFEST as never);
	(plugin as unknown as { data: unknown }).data = data;
	await plugin.onload();
	app.workspace.fireLayoutReady();
	await new Promise((r) => setTimeout(r, 10));
}

function within<T>(p: Promise<T>, ms = 30000): Promise<T> {
	return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms))]);
}

async function until(cond: () => boolean | Promise<boolean>, ms = 30000): Promise<void> {
	const start = Date.now();
	while (!(await cond())) {
		if (Date.now() - start > ms) throw new Error("condition not met in time");
		await new Promise((r) => setTimeout(r, 100));
	}
}

const remoteSnapshot = async () => JSON.stringify([await api.listShelves(), await api.listBooks(), await api.listChapters(), await api.listPages()]);

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(api);
	notices.length = 0;
	await seedRemote(api, "Shelf");
});
afterEach(() => {
	plugin?.onunload();
	(plugin as unknown as { unloadComponent(): void })?.unloadComponent();
});

/** Plugin with BookStack/ pulled, plus unrelated vault content. */
async function setUp(extra: Record<string, unknown> = {}) {
	await start(settings(extra));
	await app.vault.createFolder("BookStack");
	await app.vault.userWrite("Shelf/Book A/Intro.md", "unrelated note with a shelf-like path");
	await app.vault.userWrite("Journal/today.md", "unrelated");
	await within(plugin.syncNow());
	expect(app.vault.text("BookStack/Shelf/Book A/Intro.md")).toMatch(/Hello/);
	expect(app.vault.text("Shelf/Book A/Intro.md")).toBe("unrelated note with a shelf-like path");
}

describe("sync folder in the plugin", () => {
	it("menus and commands only act inside the sync folder", async () => {
		await setUp();
		const menuFor = (path: string) => {
			const menu = new Menu();
			app.workspace.trigger("file-menu", menu, app.vault.getAbstractFileByPath(path));
			return menu.items.map((i) => i.title);
		};
		expect(menuFor("BookStack/Shelf/Book A/Intro.md")).toEqual(["BookStack permissions…"]);
		expect(menuFor("BookStack/Shelf")).toEqual(["BookStack permissions…"]);
		expect(menuFor("Shelf/Book A/Intro.md")).toEqual([]);
		expect(menuFor("Journal/today.md")).toEqual([]);
		expect(await plugin.openPermissions("Shelf/Book A/Intro.md")).toBeNull();
	});

	it("edits outside the sync folder never trigger a live sync", async () => {
		await setUp({ syncMode: "live", debounceSec: 1, pullIntervalSec: 3600 });
		const scheduler = (plugin as unknown as { scheduler: { request(ms: number): void } }).scheduler;
		const requested: number[] = [];
		const orig = scheduler.request.bind(scheduler);
		scheduler.request = (ms: number) => {
			requested.push(ms);
			orig(ms);
		};
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile, "edited outside");
		await app.vault.userWrite("Journal/tomorrow.md", "new outside");
		expect(requested).toEqual([]);
		await app.vault.modify(app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Intro.md") as TFile, "edited inside");
		expect(requested).toEqual([1000]);
	});

	for (const reverse of [false, true]) {
		it(`follows renames and moves of the sync folder and its ancestors (${reverse ? "per-file events first" : "folder event first"})`, async () => {
			await setUp();
			app.vault.reverseRenameEvents = reverse;
			const before = await remoteSnapshot();

			await app.fileManager.renameFile(app.vault.getAbstractFileByPath("BookStack")!, "BookStack Docs");
			expect(plugin.settings.syncRoot).toBe("BookStack Docs");
			await app.vault.createFolder("Notes");
			await app.fileManager.renameFile(app.vault.getAbstractFileByPath("BookStack Docs")!, "Notes/BookStack Docs");
			expect(plugin.settings.syncRoot).toBe("Notes/BookStack Docs");
			await app.fileManager.renameFile(app.vault.getAbstractFileByPath("Notes")!, "Archive");
			expect(plugin.settings.syncRoot).toBe("Archive/BookStack Docs");
			expect(plugin.syncState.hints).toEqual([]);

			await within(plugin.syncNow());
			expect(await remoteSnapshot()).toBe(before);
			expect(plugin.syncState.getByPath("Shelf/Book A/Intro.md")).toBeTruthy();
			expect(app.vault.text("Archive/BookStack Docs/Shelf/Book A/Intro.md")).toMatch(/Hello/);
			expect(app.vault.text("Shelf/Book A/Intro.md")).toBe("unrelated note with a shelf-like path");
		});
	}

	it("a note moved within the sync folder is a move; out of it, it leaves BookStack", async () => {
		await setUp();
		await app.fileManager.renameFile(
			app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Intro.md")!,
			"BookStack/Shelf/Book A/Chapter 1/Intro.md",
		);
		await within(plugin.syncNow());
		const intro = (await api.listPages()).find((p) => p.name === "Intro")!;
		expect(intro.chapter_id).not.toBeNull();

		await app.fileManager.renameFile(app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Chapter 1/Intro.md")!, "Intro.md");
		await within(plugin.syncNow());
		expect((await api.listPages()).find((p) => p.id === intro.id)).toBeUndefined(); // removed from BookStack
		expect(app.vault.text("Intro.md")).toMatch(/Hello/); // local copy untouched
	});

	it("renaming a shelf folder inside the sync folder renames the shelf", async () => {
		await setUp();
		await app.fileManager.renameFile(app.vault.getAbstractFileByPath("BookStack/Shelf")!, "BookStack/Shelf Two");
		expect(plugin.settings.syncTargets).toEqual(["Shelf Two"]);
		await within(plugin.syncNow());
		expect((await api.listShelves()).map((s) => s.name)).toEqual(["Shelf Two"]);
	});

	it("refuses to sync when the sync folder is missing (nothing deleted anywhere)", async () => {
		await setUp();
		const before = await remoteSnapshot();
		// renamed outside Obsidian / not yet created: the setting points nowhere
		plugin.settings.syncRoot = "Gone";
		await plugin.saveSettings();
		notices.length = 0;
		await within(plugin.syncNow());
		expect(notices.join("\n")).toMatch(/sync folder "Gone" not found/);
		expect(await remoteSnapshot()).toBe(before);
		expect(app.vault.text("BookStack/Shelf/Book A/Intro.md")).toMatch(/Hello/);
	});

	it("after the sync folder is changed by hand, no deletion happens without confirmation", async () => {
		await setUp();
		const before = await remoteSnapshot();
		// another folder with a same-named shelf but different content
		await app.vault.userWrite("Other/Shelf/Book A/Something.md", "x");
		expect(await plugin.setSyncRoot("Other")).toBeNull();
		expect(plugin.settings.confirmNextDeletions).toBe(true);

		// background run: deletions are not applied
		await within((plugin as unknown as { scheduler: { runNow(): Promise<void> } }).scheduler.runNow());
		expect((await api.listPages()).map((p) => p.name).sort()).toEqual(
			JSON.parse(before)[3].map((p: { name: string }) => p.name).concat(["Something"]).sort(),
		);
		expect(plugin.settings.confirmNextDeletions).toBe(true);

		// manual run: asked, declined → still nothing deleted
		openedModals.length = 0;
		const run = plugin.syncNow();
		await until(() => openedModals.length > 0);
		expect(openedModals[0].constructor.name).toBe("ConfirmDeletionModal");
		(openedModals[0] as { close(): void }).close(); // declined
		await within(run);
		expect((await api.listPages()).some((p) => p.name === "Intro")).toBe(true);
		expect(plugin.settings.confirmNextDeletions).toBe(true);

		// back to the right folder. The page "Something" uploaded from "Other" is now missing
		// locally: its deletion is asked for (still every deletion) — accept it.
		expect(await plugin.setSyncRoot("BookStack")).toBeNull();
		openedModals.length = 0;
		const back = plugin.syncNow();
		await until(() => openedModals.length > 0);
		(openedModals[0] as { settle(v: boolean): void }).settle(true);
		await within(back);
		expect((await api.listPages()).some((p) => p.name === "Something")).toBe(false);
		expect((await api.listPages()).some((p) => p.name === "Intro")).toBe(true);
		expect(plugin.settings.confirmNextDeletions).toBe(false);
	});

	it("regression: a private note dragged INTO the sync folder never takes over a synced page", async () => {
		await setUp();
		const intro = (await api.listPages()).find((p) => p.name === "Intro")!;
		// vault-root "Shelf/Book A/Intro.md" (private) → inside, at a path that would collide
		// with the synced page's relative path once its "outside" marker is lost
		await app.fileManager.renameFile(
			app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md")!,
			"BookStack/Shelf/Book A/Chapter 1/Intro.md",
		);
		await within(plugin.syncNow());
		const introAfter = await api.getPageContent(intro.id);
		expect(introAfter.markdown).toBe("# Hello\n\nSome **text**."); // untouched
		expect((await api.getPage(intro.id)).chapter_id ?? null).toBeNull(); // not moved
		const created = (await api.listPages()).filter((p) => p.name === "Intro");
		expect(created).toHaveLength(2); // the dragged note became its own new page
		expect(app.vault.text("BookStack/Shelf/Book A/Intro.md")).toMatch(/Hello/);
	});

	it("a synced chapter dragged OUT of the sync folder leaves BookStack; nothing else changes", async () => {
		await setUp();
		// out to the vault-root "Shelf/Book A/" — same relative path as inside
		await app.fileManager.renameFile(
			app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Chapter 1")!,
			"Shelf/Book A/Chapter 1",
		);
		await within(plugin.syncNow());
		expect(await api.listChapters()).toEqual([]);
		expect((await api.listPages()).map((p) => p.name)).toEqual(["Intro"]);
		expect((await api.listBooks()).map((b) => b.name)).toEqual(["Book A"]);
		expect(app.vault.text("Shelf/Book A/Chapter 1/Details.md")).toMatch(/Chapter page body/); // local copy kept
		expect(app.vault.text("Shelf/Book A/Intro.md")).toBe("unrelated note with a shelf-like path");
		expect(app.vault.text("BookStack/Shelf/Book A/Intro.md")).toMatch(/Hello/);
	});

	it("an embedded picture moved in Obsidian stays tied to its file, even with a same-named decoy", async () => {
		await setUp();
		await app.vault.userWrite("BookStack/pics/radar.png", "PNG-ORIGINAL");
		const note = app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Intro.md") as TFile;
		await app.vault.modify(note, "![[radar.png]]\n");
		await within(plugin.syncNow());
		const entry = plugin.syncState.getByPath("Shelf/Book A/Intro.md")!;
		expect(entry.assets?.[0].path).toBe("pics/radar.png");
		// decoy at the vault root, then the real picture is moved outside the sync folder
		await app.vault.userWrite("radar.png", "DECOY");
		await app.vault.createFolder("Archive");
		await app.fileManager.renameFile(app.vault.getAbstractFileByPath("BookStack/pics/radar.png")!, "Archive/radar.png");
		expect(plugin.syncState.getByPath("Shelf/Book A/Intro.md")!.assets![0].path).toBe("/Archive/radar.png");
	});

	it("validates the sync folder setting", async () => {
		await setUp();
		expect(await plugin.setSyncRoot("../x")).toMatch(/not a valid folder path/);
		expect(await plugin.setSyncRoot("Nope")).toMatch(/does not exist/);
		expect(plugin.settings.syncRoot).toBe("BookStack");
		expect(await plugin.setSyncRoot("/bookstack/")).toBeNull(); // case-insensitive match, exact casing kept
		expect(plugin.settings.syncRoot).toBe("BookStack");
		expect(await plugin.setSyncRoot("")).toBeNull();
		expect(plugin.settings.syncRoot).toBe("");
	});
});
