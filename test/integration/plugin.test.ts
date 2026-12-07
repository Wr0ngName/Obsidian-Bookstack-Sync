/**
 * End-to-end tests of the real plugin class (src/main.ts) running on the
 * in-memory Obsidian mock against the docker BookStack.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { App, notices, openedModals, TFile } from "../support/obsidian-mock";
import BookStackSyncPlugin from "../../src/main";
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

	it("background syncs never open dialogs; manual syncs ask", async () => {
		const { p2 } = await seedRemote(api, "Shelf");
		await start(settings({ syncMode: "live", debounceSec: 3600, pullIntervalSec: 3600 }));
		await within(plugin.syncNow());
		await api.updatePage(p2.id, { markdown: "remote side" });
		const f = app.vault.getAbstractFileByPath("Shelf/Book A/Chapter 1/Details.md") as TFile;
		await app.vault.modify(f, "local side");
		openedModals.length = 0;

		// background run (what the interval/debounce triggers)
		await within((plugin as unknown as { scheduler: { runNow(): Promise<void> } }).scheduler.runNow());
		expect(openedModals).toHaveLength(0);
		expect(notices.some((n) => /conflict\(s\) need your decision/.test(n))).toBe(true);

		// manual run asks; answer "keep BookStack"
		const run = plugin.syncNow();
		await until(() => openedModals.length > 0);
		(openedModals[0] as { settle(v: unknown): void }).settle({ resolution: "remote", applyToAll: false });
		await within(run);
		expect(app.vault.text("Shelf/Book A/Chapter 1/Details.md")).toBe("remote side\n");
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
		expect(JSON.parse(adapter.files.get(`${MANIFEST.dir}/bookstack-sync.json`)!).version).toBe(2);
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
		expect(app.vault.text("Shelf/Book A/Pictured.md")).toBe("![[shot.png]]\n");
		const f = app.vault.getAbstractFileByPath("_attachments/shot.png") as TFile;
		expect(f).toBeTruthy();
		expect(Buffer.from(f.bytes!).equals(png)).toBe(true);
		await within(plugin.syncNow());
		expect(app.vault.paths().filter((p) => p.startsWith("_attachments/"))).toEqual(["_attachments/shot.png"]);
	});

	it("reports configuration problems instead of crashing", async () => {
		await start(settings({ apiTokenSecret: "" }));
		await within(plugin.syncNow());
		expect(notices.at(-1)).toMatch(/API token is not configured/);
		await start(settings({ apiTokenSecret: "wrong" }));
		await within(plugin.syncNow());
		expect(notices.at(-1)).toMatch(/Authentication\/permission error/);
		await within(plugin.syncNow()); // still not blocked after a failure
	});
});
