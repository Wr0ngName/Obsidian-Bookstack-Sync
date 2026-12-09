/**
 * What the user SEES when BookStack refuses something or a note cannot be synced:
 * the plugin class on the Obsidian mock, with a non-admin token, against the docker BookStack.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import BookStackSyncPlugin from "../../src/main";
import { BOOKSTACK_URL, makeClient, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";
import { App, notices, TFile } from "../support/obsidian-mock";

const admin = makeClient();
let app: App;
let plugin: BookStackSyncPlugin;

async function start(user: string, extra: Record<string, unknown> = {}) {
	app = new App();
	plugin = new BookStackSyncPlugin(app as never, { id: "bookstack-sync", dir: ".obsidian/plugins/bookstack-sync", version: "t" } as never);
	(plugin as unknown as { data: unknown }).data = {
		baseUrl: BOOKSTACK_URL,
		apiTokenId: `${user}tokenid`,
		apiTokenSecret: `${user}tokensecret`,
		syncMode: "manual",
		syncDirection: "both",
		hasRunBefore: true,
		logLevel: "error",
		syncTargets: ["Shelf"],
		syncRoot: "BookStack",
		...extra,
	};
	await plugin.onload();
	await app.vault.createFolder("BookStack");
	app.workspace.fireLayoutReady();
	await plugin.syncNow();
}

/** warnings about unsyncable notes are grouped over a short delay */
const settle = () => new Promise((r) => setTimeout(r, 400));
const statusBar = () => (plugin as unknown as { statusBar: { text: string }[] }).statusBar;
const background = () => (plugin as unknown as { scheduler: { runNow(): Promise<void> } }).scheduler.runNow();

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(admin);
	await seedRemote(admin, "Shelf");
	notices.length = 0;
});
afterEach(() => {
	plugin?.onunload();
	(plugin as unknown as { unloadComponent(): void })?.unloadComponent();
});

describe("what the user sees", () => {
	it("a new book that BookStack refuses to put on the shelf: nothing half-done, clearly reported, no notice storm", async () => {
		await start("noshelf");
		notices.length = 0;
		await app.vault.createFolder("BookStack/Shelf/My Book");
		await app.vault.create("BookStack/Shelf/My Book/My page.md", "hello");
		await plugin.syncNow();
		expect((await admin.listBooks()).map((b) => b.name)).toEqual(["Book A"]); // no stray book
		expect(notices.join("\n")).toMatch(/1 refused by BookStack.*1 can't be synced where they are.*Show last sync report/);
		expect(notices.join("\n")).not.toMatch(/failed|token/i);
		// the status bar keeps showing it
		expect(statusBar()[1].text).toMatch(/⚠ 2/);
		// the page itself says why when it is open
		app.workspace.activeFile = app.vault.getAbstractFileByPath("BookStack/Shelf/My Book/My page.md") as TFile;
		app.workspace.trigger("file-open");
		expect(statusBar()[0].text).toBe("⚠ BookStack: not synced");
		expect(plugin.noteStatusFor("BookStack/Shelf/My Book/My page.md")!.detail).toMatch(/its folder is not in BookStack/);
		expect(plugin.noteStatusFor("BookStack/Shelf/My Book/My page.md")).toBeTruthy();
		// background syncs: still visible in the status bar, but no repeated notices
		notices.length = 0;
		await background();
		await background();
		expect(notices).toEqual([]);
		expect(statusBar()[1].text).toMatch(/⚠/);
		expect((await admin.listBooks()).map((b) => b.name)).toEqual(["Book A"]);
	});

	it("notes created where they can never sync are flagged immediately", async () => {
		await start("editor");
		notices.length = 0;
		await app.vault.create("BookStack/Loose at root.md", "x");
		await settle();
		await app.vault.create("BookStack/Shelf/Loose in shelf.md", "x");
		await settle();
		await app.vault.createFolder("BookStack/Unselected");
		await app.vault.create("BookStack/Unselected/Note.md", "x");
		await settle();
		expect(notices).toHaveLength(3);
		expect(notices[0]).toMatch(/"Loose at root\.md" will not be synced — .*directly in the sync folder/);
		expect(notices[1]).toMatch(/"Loose in shelf\.md" will not be synced — .*inside a book/);
		expect(notices[2]).toMatch(/"Note\.md" will not be synced — .*"Unselected" is not selected/);
		// a correct place: no warning, and the indicator says it will be created
		notices.length = 0;
		await app.vault.create("BookStack/Shelf/Book A/Fine.md", "x");
		expect(notices).toEqual([]);
		app.workspace.activeFile = app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Fine.md") as TFile;
		app.workspace.trigger("file-open");
		expect(statusBar()[0].text).toBe("BookStack: not yet synced");
		await plugin.syncNow();
		expect(statusBar()[0].text).toBe("BookStack: synced");
		// moving a synced note somewhere unsyncable is flagged too
		notices.length = 0;
		await app.fileManager.renameFile(app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Fine.md")!, "BookStack/Shelf/Fine.md");
		await settle();
		expect(notices.join("\n")).toMatch(/"Fine\.md" will not be synced/);
	});

	it("moving a whole folder somewhere unsyncable: one notice, not one per note", async () => {
		await start("editor");
		await app.vault.createFolder("BookStack/Shelf/Book A/Sub");
		for (const n of ["a", "b", "c", "d"]) await app.vault.create(`BookStack/Shelf/Book A/Sub/${n}.md`, n);
		await settle();
		notices.length = 0;
		// moved to the top of the sync folder: its notes land in a "shelf" that is not selected
		await app.fileManager.renameFile(app.vault.getAbstractFileByPath("BookStack/Shelf/Book A/Sub")!, "BookStack/Sub");
		await settle();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatch(/4 notes will not be synced \("a\.md", "b\.md", "c\.md" and 1 more\) — .*"Sub" is not selected/);
	});

	it("notes in hidden or ignored folders are not BookStack's business (no indicator)", async () => {
		await start("editor", { ignorePatterns: ["drafts"] });
		await app.vault.createFolder("BookStack/Shelf/Book A/.hidden");
		await app.vault.create("BookStack/Shelf/Book A/.hidden/x.md", "x");
		await app.vault.createFolder("BookStack/Shelf/Book A/drafts");
		await app.vault.create("BookStack/Shelf/Book A/drafts/y.md", "y");
		expect(plugin.noteStatusFor("BookStack/Shelf/Book A/.hidden/x.md")).toBeNull();
		expect(plugin.noteStatusFor("BookStack/Shelf/Book A/drafts/y.md")).toBeNull();
		await settle();
		expect(notices.filter((n) => /will not be synced/.test(n))).toEqual([]);
	});

	it("a conflict found by background syncs is announced once, not every few minutes", async () => {
		await start("editor", { conflictPolicy: "ask" });
		const intro = "BookStack/Shelf/Book A/Intro.md";
		await app.vault.modify(app.vault.getAbstractFileByPath(intro) as TFile, "local");
		const p = (await admin.listPages()).find((x) => x.name === "Intro")!;
		await admin.updatePage(p.id, { markdown: "remote" });
		notices.length = 0;
		await background();
		expect(notices.filter((n) => /need your decision/.test(n))).toHaveLength(1);
		notices.length = 0;
		await background();
		await background();
		expect(notices).toEqual([]);
	});

	it("a read-only user editing a note: refusal visible on the note, edit kept, retried on Sync now only", async () => {
		await start("viewer");
		const intro = "BookStack/Shelf/Book A/Intro.md";
		await app.vault.modify(app.vault.getAbstractFileByPath(intro) as TFile, "my local edit");
		notices.length = 0;
		await plugin.syncNow();
		expect(notices.join("\n")).toMatch(/1 refused by BookStack/);
		app.workspace.activeFile = app.vault.getAbstractFileByPath(intro) as TFile;
		app.workspace.trigger("file-open");
		expect(statusBar()[0].text).toBe("⚠ BookStack: refused");
		expect(plugin.noteStatusFor(intro)!.detail).toMatch(/no edit permission.*set the sync direction to Pull/);
		expect(app.vault.text(intro)).toBe("my local edit");
		expect((await admin.getPageContent((await admin.listPages()).find((p) => p.name === "Intro")!.id)).markdown).toBe(
			"# Hello\n\nSome **text**.",
		);
	});
});
