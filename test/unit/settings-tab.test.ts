/**
 * The declarative settings tab (Obsidian 1.13+): every setting is defined (so it is searchable),
 * and values go through getControlValue / setControlValue with the plugin's normalisation.
 */
import { beforeEach, describe, expect, it } from "vitest";
import BookStackSyncPlugin from "../../src/main";
import { BookStackSyncSettingTab } from "../../src/obsidian/settings-tab";
import { App } from "../support/obsidian-mock";

type Def = { name?: string; heading?: string; items?: Def[]; visible?: boolean | (() => boolean); control?: { key: string; validate?: (v: string) => unknown } };

let app: App;
let plugin: BookStackSyncPlugin;
let tab: BookStackSyncSettingTab;

function all(defs: Def[]): Def[] {
	return defs.flatMap((d) => (d.items ? [d, ...all(d.items)] : [d]));
}
const byName = (name: string) => all(tab.getSettingDefinitions() as Def[]).find((d) => d.name === name)!;
const visible = (d: Def) => (typeof d.visible === "function" ? d.visible() : d.visible !== false);

beforeEach(async () => {
	app = new App();
	await app.vault.createFolder("Shelf");
	await app.vault.createFolder("Other");
	await app.vault.createFolder(".hidden");
	plugin = new BookStackSyncPlugin(app as never, { id: "bookstack-sync", dir: ".obsidian/plugins/bookstack-sync", version: "t" } as never);
	(plugin as unknown as { data: unknown }).data = {
		baseUrl: "https://bs.example",
		syncMode: "manual",
		syncDirection: "both",
		hasRunBefore: true,
		syncTargets: ["Shelf"],
		ignorePatterns: ["*.excalidraw.md"],
	};
	await plugin.onload();
	tab = new BookStackSyncSettingTab(app as never, plugin);
});

describe("declarative settings tab", () => {
	it("defines every setting, grouped, with one toggle per shelf folder (hidden folders excluded)", () => {
		const defs = tab.getSettingDefinitions() as Def[];
		expect(defs.map((g) => g.heading)).toEqual(["Connection", "Sync", "Synced shelves", "Advanced"]);
		const names = all(defs).map((d) => d.name);
		for (const n of [
			"BookStack URL",
			"API token ID",
			"API token secret",
			"Test connection",
			"Direction",
			"Mode",
			"Periodic sync (seconds)",
			"Delay after edits (seconds)",
			"Conflicts",
			"Deletion safety threshold",
			"Download limit for images and attachments (MB)",
			"Sync folder",
			"Shelf",
			"Other",
			"Ignored files and folders",
			"Log level",
			"Reset sync state",
		]) {
			expect(names).toContain(n);
		}
		expect(names).not.toContain(".hidden");
	});

	it("shelf toggles read and write the selected shelves", async () => {
		expect(tab.getControlValue("shelf:Shelf")).toBe(true);
		expect(tab.getControlValue("shelf:Other")).toBe(false);
		await tab.setControlValue("shelf:Other", true);
		expect(plugin.settings.syncTargets.sort()).toEqual(["Other", "Shelf"]);
		await tab.setControlValue("shelf:Shelf", false);
		expect(plugin.settings.syncTargets).toEqual(["Other"]);
	});

	it("numbers are clamped to their limits; non-numbers are ignored", async () => {
		await tab.setControlValue("pullIntervalSec", 5);
		expect(plugin.settings.pullIntervalSec).toBe(15);
		await tab.setControlValue("deletionGuard", "abc");
		expect(plugin.settings.deletionGuard).toBe(10);
		await tab.setControlValue("deletionGuard", 7.6);
		expect(plugin.settings.deletionGuard).toBe(8);
	});

	it("ignored names are edited as one comma-separated text", async () => {
		expect(tab.getControlValue("ignorePatterns")).toBe("*.excalidraw.md");
		await tab.setControlValue("ignorePatterns", " Templates , *.tmp ,, ");
		expect(plugin.settings.ignorePatterns).toEqual(["Templates", "*.tmp"]);
		expect(tab.getControlValue("ignorePatterns")).toBe("Templates, *.tmp");
	});

	it("live-mode settings are shown only in live mode", async () => {
		expect(visible(byName("Periodic sync (seconds)"))).toBe(false);
		await tab.setControlValue("syncMode", "live");
		expect(visible(byName("Periodic sync (seconds)"))).toBe(true);
		expect(visible(byName("Delay after edits (seconds)"))).toBe(true);
		expect((tab as unknown as { domRefreshes: number }).domRefreshes).toBe(1);
	});

	it("the URL is validated inline; text values are trimmed", async () => {
		const validate = byName("BookStack URL").control!.validate!;
		expect(validate("ftp://nope")).toBeTruthy();
		expect(validate("https://docs.example.com")).toBeUndefined();
		expect(validate("")).toBeUndefined();
		await tab.setControlValue("apiTokenId", "  abc  ");
		expect(plugin.settings.apiTokenId).toBe("abc");
	});

	it("choosing a direction counts as the first-run choice", async () => {
		plugin.settings.hasRunBefore = false;
		await tab.setControlValue("syncDirection", "pull");
		expect(plugin.settings.syncDirection).toBe("pull");
		expect(plugin.settings.hasRunBefore).toBe(true);
	});

	it("a missing sync folder is flagged in the tab", async () => {
		expect(visible(byName("Sync folder not found"))).toBe(false);
		plugin.settings.syncRoot = "Nowhere";
		expect(visible(byName("Sync folder not found"))).toBe(true);
	});
});
