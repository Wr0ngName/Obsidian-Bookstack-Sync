/**
 * End-to-end tests of the real plugin class (src/main.ts) running on the
 * in-memory Obsidian mock against the docker BookStack.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { App, Menu, notices, openedModals, TFile } from "../support/obsidian-mock";
import BookStackSyncPlugin from "../../src/main";
import { hashText } from "../../src/core/content";
import { BookStackClient, BookStackError } from "../../src/core/bookstack-api";
import { BOOKSTACK_URL, makeClient, seedRemote, TOKEN_ID, TOKEN_SECRET, waitForBookStack, wipeBookStack } from "../support/harness";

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
		...extra,
	};
}

async function start(data: unknown, files: Record<string, string> = {}): Promise<void> {
	app = new App();
	for (const [p, c] of Object.entries(files)) await app.vault.adapter.write(p, c);
	plugin = new BookStackSyncPlugin(app as never, MANIFEST as never);
	(plugin as unknown as { data: unknown }).data = data;
	await plugin.onload();
	app.workspace.fireLayoutReady();
	await new Promise((r) => setTimeout(r, 10));
}

/** Fail fast instead of hanging forever (the v1 bug made syncs wait indefinitely). */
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

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(api);
	notices.length = 0;
	openedModals.length = 0;
});
afterEach(() => {
	plugin?.onunload();
	(plugin as unknown as { unloadComponent(): void })?.unloadComponent();
});

describe("plugin end-to-end", () => {
	it("regression: renaming a file outside the synced folders never blocks syncing", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		await app.vault.userWrite("mmwave_radar.png", "png");
		await within(plugin.syncNow());
		expect(app.vault.paths()).toContain("Shelf/Book A/Intro.md");

		// the exact v1 trigger: move/rename an image at the vault root
		await app.fileManager.renameFile(app.vault.getAbstractFileByPath("mmwave_radar.png")!, "radar.png");
		// ...and a synced folder (v1 also froze here: `else return` without releasing the lock)
		await app.fileManager.renameFile(app.vault.getAbstractFileByPath("Shelf/Book A")!, "Shelf/Book B");

		await within(plugin.syncNow());
		expect((await api.listBooks()).map((b) => b.name)).toEqual(["Book B"]);
		await within(plugin.syncNow()); // and again: still not blocked
		expect(notices.some((n) => /failed/i.test(n))).toBe(false);
	});

	it("engine-initiated renames do not echo back as user renames", async () => {
		const { p1 } = await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		await api.updatePage(p1.id, { name: "Intro renamed" });
		await api.renameBook((await api.listBooks())[0].id, "Book Z");
		await within(plugin.syncNow());
		expect(app.vault.paths()).toContain("Shelf/Book Z/Intro renamed.md");
		expect(plugin.syncState.hints).toEqual([]);
		const pagesBefore = await api.listPages();
		await within(plugin.syncNow());
		expect(await api.listPages()).toEqual(pagesBefore); // nothing touched remotely
	});

	it("live mode syncs local edits after the debounce delay", async () => {
		await seedRemote(api, "Shelf");
		await start(settings({ syncMode: "live", debounceSec: 1, pullIntervalSec: 3600 }));
		await until(() => app.vault.paths().includes("Shelf/Book A/Intro.md"));
		await new Promise((r) => setTimeout(r, 500));
		await app.vault.userWrite("Shelf/Book A/Intro.md", "typed in obsidian");
		await until(async () => {
			const page = (await api.listPages()).find((p) => p.name === "Intro")!;
			return (await api.getPageContent(page.id)).markdown === "typed in obsidian";
		});
	});

	it("a conflict found by an automatic sync opens its dialog right away; the answer is applied", async () => {
		const { p2 } = await seedRemote(api, "Shelf");
		await start(settings({ syncMode: "live", debounceSec: 3600, pullIntervalSec: 3600 }));
		await within(plugin.syncNow());
		await api.updatePage(p2.id, { markdown: "remote side" });
		const f = app.vault.getAbstractFileByPath("Shelf/Book A/Chapter 1/Details.md") as TFile;
		await app.vault.modify(f, "local side");
		openedModals.length = 0;

		// automatic run (what the interval/debounce triggers): it completes, then the dialog opens
		await within((plugin as unknown as { scheduler: { runNow(): Promise<void> } }).scheduler.runNow());
		await until(() => openedModals.length > 0);
		expect(openedModals[0].constructor.name).toBe("ConflictModal");
		expect(notices.some((n) => /run "Sync now"/.test(n))).toBe(false);
		(openedModals[0] as { settle(v: unknown): void }).settle({ resolution: "remote", applyToAll: false });
		await until(() => app.vault.text("Shelf/Book A/Chapter 1/Details.md") === "remote side\n");
	});

	it("links pulled from BookStack follow the user's link settings (wikilinks on or off)", async () => {
		const { p1, p2 } = await seedRemote(api, "Shelf");
		await api.updatePage(p1.id, { markdown: `See [the details](/link/${p2.id}).` });
		await start(settings());
		await within(plugin.syncNow());
		expect(app.vault.text("Shelf/Book A/Intro.md")).toContain("See [[Details|the details]].");

		// "Use [[Wikilinks]]" turned off: a NEW link from BookStack is written as a markdown link;
		// the link already in the note is never rewritten
		await api.updatePage(p1.id, { markdown: `See [the details](/link/${p2.id}), [more](/link/${p2.id}).` });
		app.fileManager.useMarkdownLinks = true;
		await within(plugin.syncNow());
		expect(app.vault.text("Shelf/Book A/Intro.md")).toContain(
			"See [[Details|the details]], [more](Shelf/Book%20A/Chapter%201/Details.md).",
		);
		// a local edit: both go back to BookStack exactly as BookStack had them
		const f = app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile;
		await app.vault.modify(f, app.vault.text("Shelf/Book A/Intro.md")!.replace("See", "Please see"));
		await within(plugin.syncNow());
		expect((await api.getPageContent(p1.id)).markdown).toBe(`Please see [the details](/link/${p2.id}), [more](/link/${p2.id}).`);
	});

	it('old "Tags:" lines are converted only from the settings, after showing the count and asking', async () => {
		const { p1 } = await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		// what an earlier version left: the Tags: line, recorded as in sync
		const path = "Shelf/Book A/Intro.md";
		const legacy = "# Hello\n\nSome **text**.\n\nTags: #topic/getting_started\n";
		const f = app.vault.getAbstractFileByPath(path) as TFile;
		await app.vault.modify(f, legacy);
		const st = (plugin as unknown as { syncState: { getByPath(p: string): Record<string, unknown> } }).syncState;
		const e = st.getByPath(path);
		e.hash = hashText(legacy);
		e.mtime = f.stat.mtime;
		delete e.vhash;
		const rev = (await api.getPage(p1.id)).revision_count;

		await within(plugin.syncNow());
		expect(app.vault.text(path)).toBe(legacy); // a sync never converts it
		expect((await api.getPage(p1.id)).revision_count).toBe(rev);

		openedModals.length = 0;
		const declined = plugin.convertTagLines();
		await until(() => openedModals.length > 0);
		expect(openedModals[0].constructor.name).toBe("ConfirmModal");
		(openedModals[0] as { close(): void }).close(); // Cancel / Esc
		await within(declined);
		expect(app.vault.text(path)).toBe(legacy);

		openedModals.length = 0;
		notices.length = 0;
		const confirmed = plugin.convertTagLines();
		await until(() => openedModals.length > 0);
		(openedModals[0] as { settle(v: boolean): void }).settle(true);
		await within(confirmed);
		expect(app.vault.text(path)).toBe("---\ntags:\n  - topic/getting_started\n---\n# Hello\n\nSome **text**.\n");
		expect(notices.join("\n")).toMatch(/tags moved into properties in 1 note/);
		await within(plugin.syncNow());
		expect((await api.getPage(p1.id)).revision_count).toBe(rev); // BookStack not modified

		notices.length = 0;
		await within(plugin.convertTagLines());
		expect(notices.join("\n")).toMatch(/no note uses the old "Tags:" line/);
	});

	it("closing the conflict dialog with Esc skips instead of hanging", async () => {
		const { p2 } = await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		await api.updatePage(p2.id, { markdown: "remote side" });
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Chapter 1/Details.md") as TFile, "local side");
		const run = plugin.syncNow();
		await until(() => openedModals.length > 0);
		(openedModals[0] as { close(): void }).close();
		await within(run);
		expect(app.vault.text("Shelf/Book A/Chapter 1/Details.md")).toBe("local side");
	});

	it("migrates a v1 install: settings + database, without transfers, keeping a backup", async () => {
		const seed = await seedRemote(api, "Shelf");
		// first, materialise the files like v1 had them
		await start(settings());
		await within(plugin.syncNow());
		const files = new Map(app.vault.paths().map((p) => [p, app.vault.text(p)]));
		plugin.onunload();

		const stamp = new Date(Date.now() + 5000).toString();
		const v1db = {
			local: Array.from(files.keys()).map((p) => ({ path: p, lastSynced: stamp, lastModified: stamp })),
			remote: [
				{ type: "bookshelf", id: seed.shelf.id, name: "Shelf" },
				{ type: "book", id: seed.book.id, name: "Book A", shelfId: seed.shelf.id },
				{ type: "chapter", id: seed.chapter.id, name: "Chapter 1", bookId: seed.book.id },
				{ type: "page", id: seed.p1.id, name: "Intro", bookId: seed.book.id },
				{ type: "page", id: seed.p2.id, name: "Details", bookId: seed.book.id, chapterId: seed.chapter.id },
			],
			mapping: [
				{ type: "bookshelf", id: seed.shelf.id, path: "Shelf" },
				{ type: "book", id: seed.book.id, path: "Shelf/Book A" },
				{ type: "chapter", id: seed.chapter.id, path: "Shelf/Book A/Chapter 1" },
				{ type: "page", id: seed.p1.id, path: "Shelf/Book A/Intro.md" },
				{ type: "page", id: seed.p2.id, path: "Shelf/Book A/Chapter 1/Details.md" },
			],
			trashed: [],
		};
		// v1 settings with the "nothing" bug → must become "none" and not sync
		await start(settings({ syncDirection: "nothing", syncMode: "live" }), {
			[`${MANIFEST.dir}/bookstack-sync.json`]: JSON.stringify(v1db),
		});
		expect(plugin.settings.syncDirection).toBe("none");
		for (const [p, c] of files) if (c !== undefined) await app.vault.userWrite(p, c);
		else if (!app.vault.getAbstractFileByPath(p)) await app.vault.createFolder(p);

		plugin.settings.syncDirection = "both";
		await plugin.saveSettings();
		const pagesBefore = JSON.stringify(await api.listPages());
		await within(plugin.syncNow());
		expect(JSON.stringify(await api.listPages())).toBe(pagesBefore);
		expect(plugin.syncState.size).toBe(5);
		const adapter = app.vault.adapter as unknown as { files: Map<string, string> };
		expect(adapter.files.has(`${MANIFEST.dir}/bookstack-sync.v1-backup.json`)).toBe(true);
		// migrated into this device's own sync data file (the shared v1 file is left as it was)
		const own = [...adapter.files.keys()].find((k) => /\/bookstack-sync\.[0-9a-f-]{36}\.json$/.test(k))!;
		expect(JSON.parse(adapter.files.get(own)!).version).toBe(2);
	});

	it("uploads a linked file through the Obsidian adapter (metadataCache, readBinary, requestUrl multipart)", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		await app.vault.userWrite("_attachments/spec sheet.pdf", "%PDF-1.4 fake");
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile, "See [[spec sheet.pdf]]\n");
		await within(plugin.syncNow());
		const page = (await api.listPages()).find((p) => p.name === "Intro")!;
		expect((await api.getPageContent(page.id)).markdown).toMatch(/^See \[spec sheet\.pdf\]\(http[^)]+\/attachments\/\d+\)$/);
		expect(app.vault.text("Shelf/Book A/Intro.md")).toBe("See [[spec sheet.pdf]]\n");
		expect(notices.some((n) => /error/i.test(n))).toBe(false);
	});

	it("downloads a BookStack image into Obsidian's attachment folder through the adapter", async () => {
		const { book } = await seedRemote(api, "Shelf");
		const page = await api.createPage({ book_id: book.id }, "Pictured", "x", []);
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
			"base64",
		);
		const img = await api.uploadImage(page.id, "shot.png", new Uint8Array(png));
		await api.updatePage(page.id, { markdown: `![shot](${img.url})` });
		await start(settings());
		await within(plugin.syncNow());
		expect(app.vault.text("Shelf/Book A/Pictured.md")).toBe("![[_attachments/shot.png]]\n");
		const f = app.vault.getAbstractFileByPath("_attachments/shot.png") as TFile;
		expect(f).toBeTruthy();
		expect(Buffer.from(f.bytes!).equals(png)).toBe(true);
		await within(plugin.syncNow());
		expect(app.vault.paths().filter((p) => p.startsWith("_attachments/"))).toEqual(["_attachments/shot.png"]);
	});

	it("edits BookStack permissions from the note/folder menu and the command", async () => {
		const { book, p1 } = await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		await app.vault.userWrite("Unsynced/x.md", "x");

		// right-click: only synced items get the entry
		const menuFor = (path: string) => {
			const menu = new Menu();
			app.workspace.trigger("file-menu", menu, app.vault.getAbstractFileByPath(path));
			return menu.items.map((i) => i.title);
		};
		expect(menuFor("Shelf/Book A")).toEqual(["BookStack permissions…"]);
		expect(menuFor("Shelf/Book A/Intro.md")).toEqual(["BookStack permissions…"]);
		expect(menuFor("Unsynced/x.md")).toEqual([]);

		// restrict the book: viewers cannot see it
		const modal = (await plugin.openPermissions("Shelf/Book A"))!;
		expect(modal).not.toBeNull();
		expect(modal.form.inheriting).toBe(true);
		modal.form.setInheriting(false);
		modal.form.setFallback("view", true);
		modal.form.addRole(modal.form.addableRoles().find((r) => r.display_name === "Viewer")!);
		modal.form.setRole(3, "view", false);
		expect(await modal.save()).toBe(true);
		const bookPerms = await api.getPermissions("book", book.id);
		expect(bookPerms.fallback_permissions).toMatchObject({ inheriting: false, view: true, update: false });
		expect(bookPerms.role_permissions).toEqual([expect.objectContaining({ role_id: 3, view: false })]);

		// command on the active note: let editors edit this page only
		app.workspace.activeFile = app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile;
		const cmd = (plugin as unknown as { commands: { id: string; checkCallback?: (c: boolean) => boolean }[] }).commands.find((c) => c.id === "bookstack-permissions")!;
		expect(cmd.checkCallback!(true)).toBe(true);
		const pageModal = (await plugin.openPermissions("Shelf/Book A/Intro.md"))!;
		pageModal.form.addRole(pageModal.form.addableRoles().find((r) => r.display_name === "Editor")!);
		pageModal.form.setRole(2, "update", true);
		expect(await pageModal.save()).toBe(true);
		expect((await api.getPermissions("page", p1.id)).role_permissions).toEqual([
			expect.objectContaining({ role_id: 2, view: true, update: true }),
		]);

		// syncing afterwards leaves them alone
		await app.vault.modify(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md") as TFile, "edited\n");
		await within(plugin.syncNow());
		expect((await api.getPermissions("page", p1.id)).role_permissions).toHaveLength(1);
		expect((await api.getPermissions("book", book.id)).fallback_permissions.inheriting).toBe(false);

		app.workspace.activeFile = app.vault.getAbstractFileByPath("Unsynced/x.md") as TFile;
		expect(cmd.checkCallback!(true)).toBe(false);
	});

	it('permissions dialog with a NON-admin token: a user who may manage permissions but not "Manage roles" can open, edit and save', async () => {
		const { book } = await seedRemote(api, "Shelf");
		// restrict the book first (as admin), so it has a role row to edit
		await api.setPermissions("book", book.id, { fallback_permissions: { inheriting: true }, role_permissions: [{ role_id: 3, view: true, create: false, update: false, delete: false }] });
		await start(settings({ apiTokenId: "permmanagertokenid", apiTokenSecret: "permmanagertokensecret" }));
		await within(plugin.syncNow());
		const modal = (await plugin.openPermissions("Shelf/Book A"))!;
		expect(modal).not.toBeNull(); // regression: listing ALL roles is refused to this user, the dialog used to give up
		expect(modal.form.availableRoles).toBeNull(); // only the item's roles; the dialog says why
		expect(modal.form.roles.map((r) => r.roleId)).toEqual([3]);
		modal.form.setRole(3, "update", true);
		expect(await modal.save()).toBe(true);
		expect((await api.getPermissions("book", book.id)).role_permissions).toEqual([expect.objectContaining({ role_id: 3, view: true, update: true })]);
	});

	it("permissions dialog with a token whose user may not manage permissions: a precise message, no dialog", async () => {
		await seedRemote(api, "Shelf");
		await start(settings({ apiTokenId: "editortokenid", apiTokenSecret: "editortokensecret" }));
		await within(plugin.syncNow());
		notices.length = 0;
		expect(await plugin.openPermissions("Shelf/Book A")).toBeNull();
		expect(notices.join("\n")).toMatch(/may not manage the permissions of this book/);
	});

	it("permissions saved but refused by BookStack: a precise message, the dialog stays open with the changes", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		const modal = (await plugin.openPermissions("Shelf/Book A/Intro.md"))!;
		expect(modal).not.toBeNull();
		const refuse = vi.spyOn(BookStackClient.prototype, "setPermissions").mockRejectedValue(new BookStackError("forbidden", "This action is unauthorized", 403));
		notices.length = 0;
		expect(await modal.save()).toBe(false);
		expect(notices.join("\n")).toMatch(/could not save permissions — BookStack refused the change: the API token's user may not change the permissions of this item/);
		refuse.mockRestore();
	});

	it("permissions cannot be read because BookStack cannot be reached: says so (no dialog)", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		const down = vi.spyOn(BookStackClient.prototype, "getPermissions").mockRejectedValue(new BookStackError("network", "Cannot reach BookStack at http://bookstack: offline", undefined));
		notices.length = 0;
		expect(await plugin.openPermissions("Shelf/Book A/Intro.md")).toBeNull();
		expect(notices.join("\n")).toMatch(/cannot open permissions — Cannot reach BookStack at .*: offline/);
		down.mockRestore();
	});

	it("moves the API token secret out of the vault (data.json) into Obsidian's secret storage on update", async () => {
		await seedRemote(api, "Shelf");
		await start(settings()); // data.json as earlier versions wrote it: the secret in plain text
		const data = (plugin as unknown as { data: Record<string, unknown> }).data;
		expect(JSON.stringify(data)).not.toContain(TOKEN_SECRET);
		expect(data.apiTokenSecretName).toBe("bookstack-sync-token");
		expect(app.secretStorage.getSecret("bookstack-sync-token")).toBe(TOKEN_SECRET);
		expect(notices.join("\n")).toMatch(/no longer kept in the vault .* secret storage on this device, named "bookstack-sync-token"/);
		await within(plugin.syncNow());
		expect(app.vault.text("Shelf/Book A/Intro.md")).toBeTruthy(); // it syncs with the moved token

		// restarting on the same device: nothing more to move, nothing said
		plugin.onunload();
		(plugin as unknown as { unloadComponent(): void }).unloadComponent();
		notices.length = 0;
		const sameDevice = app;
		plugin = new BookStackSyncPlugin(sameDevice as never, MANIFEST as never);
		(plugin as unknown as { data: unknown }).data = data;
		await plugin.onload();
		sameDevice.workspace.fireLayoutReady();
		await within(plugin.syncNow());
		expect(notices.join("\n")).not.toMatch(/secret/);
	});

	it("another device that got the emptied data.json says the token must be entered there (once, also for automatic syncs)", async () => {
		await seedRemote(api, "Shelf");
		await start(settings({ apiTokenSecret: undefined, apiTokenSecretName: "bookstack-sync-token" })); // a new App: another device
		const auto = () => (plugin as unknown as { scheduler: { runNow(): Promise<void> } }).scheduler.runNow();
		await within(auto());
		const said = () => notices.filter((n) => /secret "bookstack-sync-token" is not stored on this device/.test(n)).length;
		expect(said()).toBe(1);
		await within(auto());
		expect(said()).toBe(1); // not repeated by every automatic sync
		await within(plugin.syncNow());
		expect(said()).toBe(2); // "Sync now" always says why it did nothing
		// entered on this device (Obsidian's secret storage): syncing works
		app.secretStorage.setSecret("bookstack-sync-token", TOKEN_SECRET);
		await within(plugin.syncNow());
		expect(app.vault.text("Shelf/Book A/Intro.md")).toBeTruthy();
	});

	it("a secret of the same name with another value is never overwritten", async () => {
		app = new App();
		app.secretStorage.setSecret("bookstack-sync-token", "something else");
		plugin = new BookStackSyncPlugin(app as never, MANIFEST as never);
		(plugin as unknown as { data: unknown }).data = settings();
		await plugin.onload();
		expect(app.secretStorage.getSecret("bookstack-sync-token")).toBe("something else");
		expect(app.secretStorage.getSecret("bookstack-sync-token-2")).toBe(TOKEN_SECRET);
		expect((plugin as unknown as { data: Record<string, unknown> }).data.apiTokenSecretName).toBe("bookstack-sync-token-2");
	});

	it("plain text written back by a not-yet-updated device is removed again, quietly (already moved)", async () => {
		app = new App();
		app.secretStorage.setSecret("bookstack-sync-token", TOKEN_SECRET);
		plugin = new BookStackSyncPlugin(app as never, MANIFEST as never);
		(plugin as unknown as { data: unknown }).data = settings({ apiTokenSecretName: "bookstack-sync-token" });
		await plugin.onload();
		expect(JSON.stringify((plugin as unknown as { data: unknown }).data)).not.toContain(TOKEN_SECRET);
		expect(notices).toEqual([]);
	});

	it("a shelf deleted on both sides leaves the selected shelves, with a notice", async () => {
		const seed = await seedRemote(api, "Shelf");
		await start(settings({ syncTargets: ["Shelf", "Old shelf"] })); // "Old shelf": deleted long ago
		await within(plugin.syncNow());
		expect(plugin.settings.syncTargets).toEqual(["Shelf"]);
		expect(notices.join("\n")).toMatch(/shelf "Old shelf" no longer exists in the vault or in BookStack — removed from the synced shelves/);
		await api.deleteShelf(seed.shelf.id);
		for (const b of await api.listBooks()) await api.deleteBook(b.id);
		// a whole shelf deleted: asked first (Delete), then the selection goes
		const run = plugin.syncNow();
		await until(() => openedModals.some((m) => (m as { isOpen: boolean }).isOpen));
		(openedModals.find((m) => (m as { isOpen: boolean }).isOpen) as { settle(v: boolean): void }).settle(true);
		await within(run);
		expect(await app.vault.adapter.exists("Shelf")).toBe(false);
		expect(plugin.settings.syncTargets).toEqual([]);
		expect((plugin as unknown as { data: { syncTargets: string[] } }).data.syncTargets).toEqual([]); // saved
	});

	for (const reverse of [false, true]) {
		it(`moving a folder of notes in Obsidian: one rename for the folder, not one per note (events ${reverse ? "children first" : "folder first"}); the sync moves the chapter, nothing duplicated`, async () => {
			await seedRemote(api, "Shelf");
			await start(settings());
			await within(plugin.syncNow());
			for (let i = 0; i < 20; i++) await app.vault.create(`Shelf/Book A/Chapter 1/N${i}.md`, `note ${i}`);
			await within(plugin.syncNow());
			expect((await api.listPages()).length).toBe(22);
			app.vault.reverseRenameEvents = reverse;
			const relocate = vi.spyOn(plugin.syncState, "relocateAssets");
			await app.fileManager.renameFile(app.vault.getAbstractFileByPath("Shelf/Book A/Chapter 1")!, "Shelf/Book A/Chapter One");
			if (!reverse) {
				expect(relocate).toHaveBeenCalledTimes(1); // the folder's event covers its 22 notes
				expect(plugin.syncState.hints).toHaveLength(1);
			}
			await within(plugin.syncNow());
			expect((await api.listChapters()).map((c) => c.name)).toEqual(["Chapter One"]);
			expect((await api.listPages()).length).toBe(22); // same pages, moved with their chapter
			expect(app.vault.text("Shelf/Book A/Chapter One/N7.md")).toBe("note 7");
		});
	}

	it("notes deleted or created in Obsidian are noted with their time, and consumed by the next sync", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		await app.fileManager.trashFile(app.vault.getAbstractFileByPath("Shelf/Book A/Intro.md")!);
		await app.vault.create("Shelf/Book A/New.md", "new");
		await app.vault.createFolder("Elsewhere");
		await app.vault.create("Elsewhere/Not synced.md", "x"); // not in a synced shelf: not noted
		expect([...plugin.syncState.vanished.keys()]).toEqual(["Shelf/Book A/Intro.md"]);
		expect([...plugin.syncState.appeared.keys()]).toEqual(["Shelf/Book A/New.md"]);
		await within(plugin.syncNow());
		expect(plugin.syncState.vanished.size + plugin.syncState.appeared.size).toBe(0);
	});

	it("each device keeps its own sync data; data shared by an earlier version is adopted without ever deleting a note missing here", async () => {
		const seed = await seedRemote(api, "Shelf");
		await start(settings());
		await within(plugin.syncNow());
		const files = () => (app.vault.adapter as unknown as { files: Map<string, string> }).files;
		const ownOf = (m: Map<string, string>) => [...m.keys()].filter((k) => /\/bookstack-sync\.[0-9a-f-]{36}\.json$/.test(k));
		const own = ownOf(files());
		expect(own).toHaveLength(1);
		expect(files().has(`${MANIFEST.dir}/bookstack-sync.json`)).toBe(false); // nothing written for other devices to pick up
		// another device: Obsidian Sync has copied the plugin folder (this device's file, and the
		// shared file an earlier version left), but only one of the two notes so far
		const data = files().get(own[0])!;
		await start(settings(), {
			"Shelf/Book A/Intro.md": app.vault.text("Shelf/Book A/Intro.md")!,
			[own[0]]: data,
			[`${MANIFEST.dir}/bookstack-sync.json`]: data,
		});
		await within(plugin.syncNow());
		expect((await api.listPages()).map((p) => p.id).sort()).toEqual([seed.p1.id, seed.p2.id].sort()); // nothing deleted
		expect(app.vault.text("Shelf/Book A/Chapter 1/Details.md")).toBe("Chapter page body\n"); // downloaded, the same note
		expect(ownOf(files())).toHaveLength(2); // the other device's file (copied, never read here) and this one's
	});

	it("unloading the plugin during a sync stops it: nothing more is done, nothing is shown", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		const create = app.vault.create.bind(app.vault);
		let created = 0;
		app.vault.create = (async (p: string, data: string) => {
			const f = await create(p, data);
			if (++created === 1) plugin.onunload(); // e.g. Obsidian updating the plugin mid-sync
			return f;
		}) as typeof app.vault.create;
		notices.length = 0;
		await within(plugin.syncNow());
		expect(created).toBe(1); // the second note was never written
		expect(notices).toEqual([]); // no report from an unloaded plugin
	});

	it("a failed save of the sync data stops the sync with a clear message (never carries on as if saved)", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		const write = app.vault.adapter.write.bind(app.vault.adapter);
		app.vault.adapter.write = (async (p: string, data: string) => {
			if (/bookstack-sync\.[^/]*json\.tmp$/.test(p)) throw new Error("ENOSPC: no space left on device");
			return write(p, data);
		}) as typeof app.vault.adapter.write;
		notices.length = 0;
		await within(plugin.syncNow());
		expect(notices.join("\n")).toMatch(/could not save the sync data \(bookstack-sync\.[0-9a-f-]+\.json\): ENOSPC/);
		app.vault.adapter.write = write;
		await within(plugin.syncNow()); // can save again: syncs normally
		expect(app.vault.text("Shelf/Book A/Intro.md")).toBeTruthy();
	});

	it("settings changed on disk (synced from another device) are used, not written back over", async () => {
		await seedRemote(api, "Shelf");
		await start(settings());
		(plugin as unknown as { data: Record<string, unknown> }).data = { ...settings(), syncTargets: ["Shelf", "Other"], apiTokenSecretName: "bookstack-sync-token" };
		await plugin.onExternalSettingsChange();
		expect(plugin.settings.syncTargets).toEqual(["Shelf", "Other"]);
	});

	it("reports configuration problems instead of crashing", async () => {
		await start(settings({ apiTokenSecret: "" }));
		await within(plugin.syncNow());
		expect(notices.at(-1)).toMatch(/API token is not configured/);
		await start(settings({ apiTokenSecret: "wrong" }));
		await within(plugin.syncNow());
		expect(notices.at(-1)).toMatch(/BookStack rejected the API token \(HTTP 401\)/);
		await within(plugin.syncNow()); // still not blocked after a failure
	});
});
