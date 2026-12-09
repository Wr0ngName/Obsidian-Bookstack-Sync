import { App, Notice, PluginSettingTab, Setting, TFolder } from "obsidian";
import { sanitizeName } from "../core/names";
import type BookStackSyncPlugin from "../main";
import { LIMITS, SyncDirection, SyncMode, ConflictPolicy } from "../settings";
import type { LogLevel } from "../core/logger";
import { ConfirmModal } from "./modals";

export class BookStackSyncSettingTab extends PluginSettingTab {
	private remoteShelves: string[] | null = null;

	constructor(
		app: App,
		private readonly plugin: BookStackSyncPlugin,
	) {
		super(app, plugin);
	}

	override display(): void {
		const { containerEl } = this;
		const s = this.plugin.settings;
		containerEl.empty();

		// ------------------------------------------------------- connection
		new Setting(containerEl).setName("Connection").setHeading();

		new Setting(containerEl)
			.setName("BookStack URL")
			.setDesc("Base URL of your BookStack instance, e.g. https://docs.example.com (without /api).")
			.addText((t) =>
				t
					.setPlaceholder("https://bookstack.example.com")
					.setValue(s.baseUrl)
					.onChange(async (v) => {
						s.baseUrl = v.trim();
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("API token ID")
			.addText((t) =>
				t.setValue(s.apiTokenId).onChange(async (v) => {
					s.apiTokenId = v.trim();
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("API token secret")
			.setDesc("Create a token in BookStack under your profile → API Tokens. The user needs the \"Access system API\" permission.")
			.addText((t) => {
				t.inputEl.type = "password";
				t.inputEl.autocomplete = "off";
				t.setValue(s.apiTokenSecret).onChange(async (v) => {
					s.apiTokenSecret = v.trim();
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl).setName("Test connection").addButton((b) =>
			b.setButtonText("Test").onClick(async () => {
				b.setDisabled(true);
				try {
					const shelves = await this.plugin.makeClient().listShelves();
					this.remoteShelves = shelves.map((x) => sanitizeName(x.name));
					new Notice(`BookStack: connected — ${shelves.length} shelf/shelves visible.`);
					this.display();
				} catch (e) {
					new Notice(`BookStack: ${(e as Error).message}`, 10000);
				} finally {
					b.setDisabled(false);
				}
			}),
		);

		// ------------------------------------------------------------ sync
		new Setting(containerEl).setName("Sync").setHeading();

		new Setting(containerEl)
			.setName("Direction")
			.setDesc("Pull: BookStack → Obsidian. Push: Obsidian → BookStack. Both: two-way.")
			.addDropdown((d) =>
				d
					.addOptions({ none: "Disabled", pull: "Pull only", push: "Push only", both: "Both ways" })
					.setValue(s.syncDirection)
					.onChange(async (v) => {
						s.syncDirection = v as SyncDirection;
						s.hasRunBefore = true;
						await this.plugin.saveSettings();
					}),
			);

		new Setting(containerEl)
			.setName("Mode")
			.setDesc("Live: sync automatically after edits and periodically. Manual: only via the commands / status bar.")
			.addDropdown((d) =>
				d
					.addOptions({ manual: "Manual", live: "Live" })
					.setValue(s.syncMode)
					.onChange(async (v) => {
						s.syncMode = v as SyncMode;
						await this.plugin.saveSettings();
						this.display();
					}),
			);

		if (s.syncMode === "live") {
			this.numberSetting("Periodic sync (seconds)", "How often BookStack is checked for changes.", "pullIntervalSec");
			this.numberSetting("Delay after edits (seconds)", "Wait this long after the last local change before syncing.", "debounceSec");
		}

		new Setting(containerEl)
			.setName("Conflicts")
			.setDesc("When a note changed on both sides. Automatic syncs never open dialogs: with \"Ask\", conflicts wait for a manual sync.")
			.addDropdown((d) =>
				d
					.addOptions({ ask: "Ask", local: "Keep Obsidian version", remote: "Keep BookStack version", skip: "Skip" })
					.setValue(s.conflictPolicy)
					.onChange(async (v) => {
						s.conflictPolicy = v as ConflictPolicy;
						await this.plugin.saveSettings();
					}),
			);

		this.numberSetting(
			"Deletion safety threshold",
			"Ask for confirmation when one sync would delete more items than this (0 = always ask). Automatic syncs skip such deletions until confirmed manually.",
			"deletionGuard",
		);

		this.numberSetting(
			"Download limit for images and attachments (MB)",
			"Images and attachments used by BookStack pages are downloaded into your attachment folder when pulling. Larger files stay BookStack links (0 = never download).",
			"maxDownloadMB",
		);

		// --------------------------------------------------------- targets
		const rootLabel = s.syncRoot === "" ? "the vault root" : `"${s.syncRoot}"`;
		new Setting(containerEl)
			.setName("Synced shelves")
			.setDesc(
				`Folders in ${rootLabel} mirrored as BookStack shelves (same name). Layout: Shelf/Book/Note.md and Shelf/Book/Chapter/Note.md.`,
			)
			.setHeading();

		new Setting(containerEl)
			.setName("Sync folder")
			.setDesc(
				"Vault folder that contains your shelves (empty = vault root). Nothing outside it is ever synced, renamed or deleted. Renaming or moving this folder in Obsidian updates this setting automatically.",
			)
			.addText((t) => {
				t.setPlaceholder("(vault root)").setValue(s.syncRoot);
				// apply on Enter / leaving the field, never on each keystroke
				t.inputEl.addEventListener("change", async () => {
					const err = await this.plugin.setSyncRoot(t.inputEl.value);
					if (err) {
						new Notice(`BookStack Sync: ${err}`, 8000);
						t.setValue(this.plugin.settings.syncRoot);
					} else {
						this.display();
					}
				});
			});

		const rootFolder = s.syncRoot === "" ? this.app.vault.getRoot() : this.app.vault.getAbstractFileByPath(s.syncRoot);
		const local =
			rootFolder instanceof TFolder
				? rootFolder.children.filter((c): c is TFolder => c instanceof TFolder && !c.name.startsWith(".")).map((f) => f.name)
				: [];
		if (!(rootFolder instanceof TFolder)) {
			containerEl.createEl("p", { text: `Sync folder "${s.syncRoot}" does not exist — syncing is paused.`, cls: "mod-warning" });
		}
		const names = Array.from(new Set([...local, ...(this.remoteShelves ?? []), ...s.syncTargets])).sort((a, b) =>
			a.localeCompare(b),
		);
		if (this.remoteShelves === null) {
			containerEl.createEl("p", {
				text: "Use \"Test connection\" to also list shelves that only exist in BookStack.",
				cls: "setting-item-description",
			});
		}
		for (const name of names) {
			const where = [local.includes(name) ? "vault" : null, this.remoteShelves?.includes(name) ? "BookStack" : null]
				.filter(Boolean)
				.join(" + ");
			new Setting(containerEl)
				.setName(name)
				.setDesc(where ? `exists in: ${where}` : "")
				.addToggle((t) =>
					t.setValue(s.syncTargets.includes(name)).onChange(async (on) => {
						s.syncTargets = on ? Array.from(new Set([...s.syncTargets, name])) : s.syncTargets.filter((x) => x !== name);
						await this.plugin.saveSettings();
					}),
				);
		}

		// -------------------------------------------------------- advanced
		new Setting(containerEl).setName("Advanced").setHeading();

		new Setting(containerEl)
			.setName("Ignored files and folders")
			.setDesc(
				"Comma-separated names never synced (wildcards * and ?), e.g. *.excalidraw.md, Templates. Folders without notes (attachment folders) are always ignored.",
			)
			.addText((t) =>
				t.setValue(s.ignorePatterns.join(", ")).onChange(async (v) => {
					s.ignorePatterns = v.split(",").map((x) => x.trim()).filter(Boolean);
					await this.plugin.saveSettings();
				}),
			);

		new Setting(containerEl)
			.setName("Log level")
			.setDesc("What the plugin writes to the developer console. Errors only by default; raise it to diagnose a problem.")
			.addDropdown((d) =>
			d
				.addOptions({ error: "Errors", warn: "Warnings", info: "Info", debug: "Debug" })
				.setValue(s.logLevel)
				.onChange(async (v) => {
					s.logLevel = v as LogLevel;
					await this.plugin.saveSettings();
				}),
		);

		new Setting(containerEl)
			.setName("Reset sync state")
			.setDesc(
				"Forget all links between notes and BookStack items. The next sync re-pairs items by path and content (asking when they differ). Nothing is deleted.",
			)
			.addButton((b) =>
				b
					.setButtonText("Reset")
					.setWarning()
					.onClick(async () => {
						const ok = await new ConfirmModal(
							this.app,
							"Reset sync state?",
							"Links will be rebuilt on the next sync by matching paths. Items that cannot be matched are created on the other side.",
							"Reset",
						).openAndWait();
						if (ok) await this.plugin.resetState();
					}),
			);
	}

	private numberSetting(
		name: string,
		desc: string,
		key: "pullIntervalSec" | "debounceSec" | "deletionGuard" | "maxDownloadMB",
	): void {
		const lim = LIMITS[key];
		new Setting(this.containerEl)
			.setName(name)
			.setDesc(`${desc} (${lim.min}–${lim.max})`)
			.addText((t) => {
				t.inputEl.type = "number";
				t.setValue(String(this.plugin.settings[key])).onChange(async (v) => {
					const n = Number(v);
					if (!Number.isFinite(n)) return;
					this.plugin.settings[key] = Math.min(lim.max, Math.max(lim.min, Math.round(n)));
					await this.plugin.saveSettings();
				});
			});
	}
}
