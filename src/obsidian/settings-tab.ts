import { App, Notice, PluginSettingTab, SecretComponent, SettingDefinition, SettingDefinitionItem, TFolder } from "obsidian";
import { sanitizeName } from "../core/names";
import { validateBaseUrl } from "../core/bookstack-api";
import type BookStackSyncPlugin from "../main";
import { BookStackSyncSettings, LIMITS } from "../settings";
import { ConfirmModal } from "./modals";

/** Toggle keys for shelf folders: "shelf:<folder name>". */
const SHELF = "shelf:";

/**
 * Declarative settings (Obsidian 1.13+): every setting is listed in Obsidian's settings search.
 * Values are read and written through getControlValue / setControlValue, which normalise them
 * and save like the rest of the plugin.
 */
export class BookStackSyncSettingTab extends PluginSettingTab {
	private remoteShelves: string[] | null = null;

	constructor(
		app: App,
		private readonly plugin: BookStackSyncPlugin,
	) {
		super(app, plugin);
	}

	override getControlValue(key: string): unknown {
		const s = this.plugin.settings;
		if (key.startsWith(SHELF)) return s.syncTargets.includes(key.slice(SHELF.length));
		if (key === "ignorePatterns") return s.ignorePatterns.join(", ");
		return s[key as keyof BookStackSyncSettings];
	}

	override async setControlValue(key: string, value: unknown): Promise<void> {
		const s = this.plugin.settings;
		if (key.startsWith(SHELF)) {
			const name = key.slice(SHELF.length);
			s.syncTargets = value === true ? Array.from(new Set([...s.syncTargets, name])) : s.syncTargets.filter((x) => x !== name);
		} else if (key === "ignorePatterns") {
			s.ignorePatterns = String(value)
				.split(",")
				.map((x) => x.trim())
				.filter(Boolean);
		} else if (key === "baseUrl" || key === "apiTokenId") {
			s[key] = String(value).trim();
		} else if (key in LIMITS) {
			const lim = LIMITS[key as keyof typeof LIMITS];
			const n = Number(value);
			if (!Number.isFinite(n)) return;
			s[key as keyof typeof LIMITS] = Math.min(lim.max, Math.max(lim.min, Math.round(n)));
		} else {
			(s as unknown as Record<string, unknown>)[key] = value;
			if (key === "syncDirection") s.hasRunBefore = true;
		}
		await this.plugin.saveSettings(); // normalises again, applies the schedule and log level
		if (key === "syncMode") this.refreshDomState(); // shows/hides the live-mode settings
		if (key.startsWith(SHELF)) this.update(); // shows/hides the shelf's location
	}

	override getSettingDefinitions(): SettingDefinitionItem[] {
		const s = this.plugin.settings;
		const number = (name: string, desc: string, key: keyof typeof LIMITS, visible?: () => boolean): SettingDefinition => ({
			name,
			desc: `${desc} (${LIMITS[key].min}–${LIMITS[key].max})`,
			control: { type: "number", key, min: LIMITS[key].min, max: LIMITS[key].max, step: 1 },
			visible,
		});

		return [
			{
				type: "group",
				heading: "Connection",
				items: [
					{
						name: "BookStack URL",
						desc: "Base URL of your BookStack instance, e.g. https://docs.example.com (without /api).",
						control: {
							type: "text",
							key: "baseUrl",
							placeholder: "https://bookstack.example.com",
							validate: (v) => (v.trim() === "" ? undefined : (validateBaseUrl(v.trim()) ?? undefined)),
						},
					},
					{ name: "API token ID", control: { type: "text", key: "apiTokenId" } },
					{
						name: "API token secret",
						desc: `Kept in Obsidian's secret storage on this device, not in the vault: each device needs it once. Create a token in BookStack under your profile → API Tokens. The user needs the "Access system API" permission.`,
						aliases: ["password", "token", "secret", "keychain"],
						render: (setting) => {
							setting.addComponent((el) =>
								new SecretComponent(this.app, el).setValue(this.plugin.settings.apiTokenSecretName).onChange((name) => {
									this.plugin.settings.apiTokenSecretName = name ?? "";
									this.plugin.background(this.plugin.saveSettings(), "could not save the settings");
								}),
							);
						},
					},
					{
						name: "Test connection",
						desc: "Checks the URL and token, and lists the shelves this user can see.",
						render: (setting) => {
							setting.addButton((b) =>
								b.setButtonText("Test").onClick(() => {
									if (!this.plugin.tokenSecret()) {
										new Notice("BookStack: the API token secret is not set on this device — choose or create it with “Change” above.", 10000);
										return;
									}
									b.setDisabled(true);
									this.plugin
										.makeClient()
										.listShelves()
										.then((shelves) => {
											this.remoteShelves = shelves.map((x) => sanitizeName(x.name));
											new Notice(`BookStack: connected — ${shelves.length} shelf/shelves visible.`);
											this.update();
										})
										.catch((e: unknown) => new Notice(`BookStack: ${e instanceof Error ? e.message : String(e)}`, 10000))
										// a block, not `() => b.setDisabled(false)`: that returns the button, and Obsidian
										// components have a then() method — a promise resolving to one loops forever (freeze)
										.finally(() => {
											b.setDisabled(false);
										});
								}),
							);
						},
					},
				],
			},
			{
				type: "group",
				heading: "Sync",
				items: [
					{
						name: "Direction",
						desc: "Pull: BookStack → Obsidian. Push: Obsidian → BookStack. Both: two-way.",
						control: {
							type: "dropdown",
							key: "syncDirection",
							options: { none: "Disabled", pull: "Pull only", push: "Push only", both: "Both ways" },
						},
					},
					{
						name: "Mode",
						desc: "Live: sync automatically after edits and periodically. Manual: only via the commands / status bar.",
						control: { type: "dropdown", key: "syncMode", options: { manual: "Manual", live: "Live" } },
					},
					number("Periodic sync (seconds)", "How often BookStack is checked for changes.", "pullIntervalSec", () => this.plugin.settings.syncMode === "live"),
					number("Delay after edits (seconds)", "Wait this long after the last local change before syncing.", "debounceSec", () => this.plugin.settings.syncMode === "live"),
					{
						name: "Conflicts",
						desc: 'When a note changed on both sides. With "Ask", a dialog shows both versions, also after automatic syncs.',
						control: {
							type: "dropdown",
							key: "conflictPolicy",
							options: { ask: "Ask", local: "Keep Obsidian version", remote: "Keep BookStack version", skip: "Skip" },
						},
					},
					number(
						"Deletion safety threshold",
						"Ask for confirmation when one sync would delete more items than this (0 = always ask); deleting a whole shelf always asks. Everything else keeps syncing meanwhile.",
						"deletionGuard",
					),
					number(
						"Download limit for images and attachments (MB)",
						"Images and attachments used by BookStack pages are downloaded into your attachment folder when pulling. Larger files stay BookStack links (0 = never download).",
						"maxDownloadMB",
					),
					{
						name: "Keep the BookStack ID in each note",
						desc: `Adds one property to every synced note, "bookstack: page/123", written once. With it, a note is recognised for certain even when it was moved outside Obsidian and edited, or when the plugin's sync data is lost (reinstall, a new device): it is linked back to its page instead of being matched by name and content. A copy of a note (same ID twice) becomes a new page, and is reported. The property never goes to BookStack and nothing else in your notes changes. Off: notes carry no plugin data; turning it off leaves existing properties in place (harmless, you can delete them).`,
						aliases: ["id", "frontmatter", "property", "metadata", "recover"],
						control: { type: "toggle", key: "idProperty" },
					},
				],
			},
			{
				type: "group",
				heading: "Synced shelves",
				items: [
					{
						name: "Sync folder",
						desc: "Vault folder that contains your shelves (empty = vault root). Nothing outside it is ever synced, renamed or deleted (except shelves you place elsewhere, below). Renaming or moving this folder in Obsidian updates this setting automatically. Each folder selected below is a BookStack shelf of the same name: Shelf/Book/Note.md, Shelf/Book/Chapter/Note.md. Synced shelf folders have a mark in the file explorer.",
						render: (setting) => {
							setting.addText((t) => {
								t.setPlaceholder("(vault root)").setValue(this.plugin.settings.syncRoot);
								// apply on Enter / leaving the field, never on each keystroke
								t.inputEl.addEventListener("change", () => {
									this.plugin.background(
										this.plugin.setSyncRoot(t.inputEl.value).then((err) => {
											if (err) {
												new Notice(`BookStack Sync: ${err}`, 8000);
												t.setValue(this.plugin.settings.syncRoot);
											} else {
												this.update(); // the shelf list below depends on it
											}
										}),
										"could not change the sync folder",
									);
								});
							});
						},
					},
					{
						name: "Sync folder not found",
						desc: `Folder "${s.syncRoot}" does not exist — syncing is paused until it does (or the setting is changed).`,
						visible: () => this.syncRootFolder() === null,
						searchable: false,
					},
					...this.shelfToggles(),
					{
						name: "Shelves that exist only in BookStack",
						desc: 'Use "Test connection" above to list them here too.',
						visible: () => this.remoteShelves === null,
						searchable: false,
					},
				],
			},
			{
				type: "group",
				heading: "Advanced",
				items: [
					{
						name: "Ignored files and folders",
						desc: "Comma-separated names never synced (wildcards * and ?), e.g. *.excalidraw.md, Templates. Folders without notes (attachment folders) are always ignored.",
						control: { type: "text", key: "ignorePatterns" },
					},
					{
						name: 'Move old "Tags:" lines into properties',
						desc: 'Notes synced by earlier versions may end with a "Tags: #…" line. They keep working as they are; this moves those tags into the tags property, after showing how many notes it concerns and asking. Nothing else in the notes changes; BookStack is not modified.',
						aliases: ["tags", "properties", "frontmatter", "migrate"],
						render: (setting) => {
							setting.addButton((b) => b.setButtonText("Check and convert…").onClick(() => this.plugin.background(this.plugin.convertTagLines(), "could not move the tags")));
						},
					},
					{
						name: "Log level",
						desc: "What the plugin writes to the developer console. Errors only by default; raise it to diagnose a problem.",
						control: { type: "dropdown", key: "logLevel", options: { error: "Errors", warn: "Warnings", info: "Info", debug: "Debug" } },
					},
					{
						name: "Reset sync state",
						desc: "Forget all links between notes and BookStack items. The next sync re-pairs items by path and content (asking when they differ). Nothing is deleted.",
						render: (setting) => {
							setting.addButton((b) =>
								b
									.setButtonText("Reset")
									.setDestructive()
									.onClick(() => {
										this.plugin.background(
											new ConfirmModal(
												this.app,
												"Reset sync state?",
												"Links will be rebuilt on the next sync by matching paths. Items that cannot be matched are created on the other side.",
												"Reset",
											)
												.openAndWait()
												.then((ok) => (ok ? this.plugin.resetState() : undefined)),
											"could not reset the sync state",
										);
									}),
							);
						},
					},
				],
			},
		];
	}

	private syncRootFolder(): TFolder | null {
		const root = this.plugin.settings.syncRoot;
		const f = root === "" ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(root);
		return f instanceof TFolder ? f : null;
	}

	/**
	 * One toggle per folder of the sync folder, BookStack shelf (after "Test connection") or
	 * selected target; under each selected one, where its folder is (optional).
	 */
	private shelfToggles(): SettingDefinition[] {
		const s = this.plugin.settings;
		const layout = this.plugin.layout();
		const isFolder = (p: string) => this.app.vault.getAbstractFileByPath(p) instanceof TFolder;
		const inSyncFolder = (this.syncRootFolder()?.children ?? [])
			.filter((c): c is TFolder => c instanceof TFolder && !c.name.startsWith("."))
			.map((f) => f.name)
			.filter((n) => !layout.places.has(n)); // a folder named like a shelf placed elsewhere is not that shelf
		const local = [...inSyncFolder, ...s.syncTargets.filter((t) => layout.places.has(t) && isFolder(layout.shelfFolder(t)))];
		const names = Array.from(new Set([...inSyncFolder, ...(this.remoteShelves ?? []), ...s.syncTargets])).sort((a, b) => a.localeCompare(b));
		return names.flatMap((name) => {
			const where = [local.includes(name) ? "vault" : null, this.remoteShelves?.includes(name) ? "BookStack" : null]
				.filter(Boolean)
				.join(" + ");
			const selectedButGone = !where && s.syncTargets.includes(name);
			const toggle: SettingDefinition = {
				name,
				desc: where
					? `Shelf folder — exists in: ${where}`
					: selectedButGone
						? this.remoteShelves === null
							? 'Selected, but not in the vault (use "Test connection" to check BookStack). If it no longer exists anywhere, the next sync removes it from this list.'
							: "Selected, but exists neither in the vault nor in BookStack: the next sync removes it from this list."
						: "Shelf folder",
				aliases: ["shelf", "target"],
				control: { type: "toggle", key: `${SHELF}${name}` },
			};
			if (!s.syncTargets.includes(name)) return [toggle];
			const place = layout.places.get(name);
			const location: SettingDefinition = {
				name: `Location of "${name}"`,
				desc: `Optional: the folder its shelf folder is in (now ${layout.shelfFolder(name)}). Empty: the sync folder; "/": the vault root. Changing it moves the folder there, like moving it in the file explorer (which also changes this).`,
				aliases: ["location", "place", "folder", "shelf"],
				render: (setting) => {
					setting.addText((t) => {
						const shown = () => {
							const p = this.plugin.layout().places.get(name);
							return p === undefined ? "" : p === "" ? "/" : p;
						};
						t.setPlaceholder("(sync folder)").setValue(place === undefined ? "" : place === "" ? "/" : place);
						// applied on Enter / leaving the field, never on each keystroke
						t.inputEl.addEventListener("change", () => {
							this.plugin.background(
								this.plugin.setShelfLocation(name, t.inputEl.value).then((err) => {
									if (err) {
										new Notice(`BookStack Sync: ${err}`, 8000);
										t.setValue(shown());
									} else {
										this.update();
									}
								}),
								"could not change the shelf's location",
							);
						});
					});
				},
			};
			return [toggle, location];
		});
	}
}
