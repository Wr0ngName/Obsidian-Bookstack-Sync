import { App, Modal, Setting } from "obsidian";
import type { Conflict, PlannedDeletion, Resolution } from "../core/engine";
import type { SyncDirection } from "../settings";

/**
 * Base for modals that resolve a promise. Closing the modal any way (Esc, click
 * outside, X) resolves with the fallback — v1 modals could hang forever.
 */
abstract class PromiseModal<T> extends Modal {
	private settled = false;
	private resolver!: (v: T) => void;
	readonly result: Promise<T>;

	constructor(
		app: App,
		private readonly fallback: T,
	) {
		super(app);
		this.result = new Promise<T>((r) => (this.resolver = r));
	}

	protected settle(v: T): void {
		if (this.settled) return;
		this.settled = true;
		this.resolver(v);
		this.close();
	}

	override onClose(): void {
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.resolver(this.fallback);
		}
	}

	openAndWait(): Promise<T> {
		this.open();
		return this.result;
	}
}

export class FirstRunModal extends PromiseModal<SyncDirection | null> {
	constructor(app: App) {
		super(app, null);
	}
	override onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h3", { text: "BookStack Sync — choose the sync direction" });
		contentEl.createEl("p", {
			text: "You can change this later in the settings. Nothing is synced until you also select target shelves/folders.",
		});
		const choices: [SyncDirection, string][] = [
			["both", "Both ways"],
			["pull", "Pull only (BookStack → Obsidian)"],
			["push", "Push only (Obsidian → BookStack)"],
			["none", "Disabled for now"],
		];
		const s = new Setting(contentEl);
		for (const [value, label] of choices) {
			s.addButton((b) => {
				b.setButtonText(label).onClick(() => this.settle(value));
				if (value === "both") b.setCta();
			});
		}
	}
}

export interface ConflictAnswer {
	resolution: Resolution;
	applyToAll: boolean;
}

function preview(text: string, max = 600): string {
	const t = text.length > max ? text.slice(0, max) + "\n…" : text;
	return t === "" ? "(empty)" : t;
}

export class ConflictModal extends PromiseModal<ConflictAnswer> {
	private applyToAll = false;

	constructor(
		app: App,
		private readonly conflict: Conflict,
		private readonly remaining: number,
	) {
		super(app, { resolution: "skip", applyToAll: false });
	}

	override onOpen(): void {
		const { contentEl } = this;
		const c = this.conflict;
		contentEl.createEl("h3", { text: "Sync conflict" });
		contentEl.createEl("p", {
			text:
				c.reason === "first-sync"
					? `"${c.path}" exists in Obsidian and in BookStack with different content. Which version should be kept?`
					: `"${c.path}" was modified both in Obsidian and in BookStack since the last sync. Which version should be kept?`,
		});
		const grid = contentEl.createDiv();
		grid.style.display = "grid";
		grid.style.gridTemplateColumns = "1fr 1fr";
		grid.style.gap = "8px";
		for (const [title, text] of [
			["Obsidian", c.localText],
			["BookStack", c.remoteText],
		] as const) {
			const col = grid.createDiv();
			col.createEl("strong", { text: title });
			const pre = col.createEl("pre", { text: preview(text) });
			pre.style.maxHeight = "240px";
			pre.style.overflow = "auto";
			pre.style.whiteSpace = "pre-wrap";
			pre.style.fontSize = "0.8em";
		}
		if (this.remaining > 0) {
			new Setting(contentEl)
				.setName("Apply to all remaining conflicts of this sync")
				.addToggle((t) => t.setValue(false).onChange((v) => (this.applyToAll = v)));
		}
		new Setting(contentEl)
			.addButton((b) =>
				b
					.setButtonText("Keep Obsidian version")
					.setCta()
					.onClick(() => this.settle({ resolution: "local", applyToAll: this.applyToAll })),
			)
			.addButton((b) =>
				b
					.setButtonText("Keep BookStack version")
					.onClick(() => this.settle({ resolution: "remote", applyToAll: this.applyToAll })),
			)
			.addButton((b) =>
				b.setButtonText("Skip").onClick(() => this.settle({ resolution: "skip", applyToAll: this.applyToAll })),
			);
		contentEl.createEl("p", {
			text: "The discarded version stays recoverable: BookStack keeps page revisions, Obsidian keeps File recovery snapshots.",
			cls: "setting-item-description",
		});
	}
}

export class ConfirmDeletionModal extends PromiseModal<boolean> {
	constructor(
		app: App,
		private readonly plan: PlannedDeletion[],
		private readonly total: number,
		private readonly why = "",
	) {
		super(app, false);
	}

	override onOpen(): void {
		const { contentEl } = this;
		contentEl.createEl("h3", { text: `Confirm deletion of ${this.total} item(s)` });
		contentEl.createEl("p", {
			text: `${this.why ? this.why + " " : ""}Nothing below is deleted unless you confirm; everything else keeps syncing. Deleted BookStack items go to its recycle bin; deleted notes go to the vault's .trash folder.`,
		});
		const list = contentEl.createEl("ul");
		const shown = this.plan.slice(0, 30);
		for (const p of shown) {
			const where = p.side === "remote" ? "in BookStack" : "in Obsidian";
			list.createEl("li", { text: `${p.type} "${p.path}" ${where}${p.count > 1 ? ` (${p.count} items)` : ""}` });
		}
		if (this.plan.length > shown.length) list.createEl("li", { text: `… and ${this.plan.length - shown.length} more` });
		new Setting(contentEl)
			.addButton((b) => b.setButtonText("Delete").setWarning().onClick(() => this.settle(true)))
			.addButton((b) => b.setButtonText("Cancel (keep everything)").setCta().onClick(() => this.settle(false)));
	}
}

export class ReportModal extends Modal {
	constructor(
		app: App,
		private readonly title: string,
		private readonly lines: { label: string; items: string[] }[],
	) {
		super(app);
	}
	override onOpen(): void {
		this.contentEl.createEl("h3", { text: this.title });
		for (const section of this.lines) {
			if (section.items.length === 0) continue;
			this.contentEl.createEl("h4", { text: section.label });
			const ul = this.contentEl.createEl("ul");
			for (const i of section.items.slice(0, 200)) ul.createEl("li", { text: i });
			if (section.items.length > 200) ul.createEl("li", { text: `… ${section.items.length - 200} more (see console)` });
		}
	}
	override onClose(): void {
		this.contentEl.empty();
	}
}

export class ConfirmModal extends PromiseModal<boolean> {
	constructor(
		app: App,
		private readonly title: string,
		private readonly body: string,
		private readonly cta: string,
	) {
		super(app, false);
	}
	override onOpen(): void {
		this.contentEl.createEl("h3", { text: this.title });
		this.contentEl.createEl("p", { text: this.body });
		new Setting(this.contentEl)
			.addButton((b) => b.setButtonText(this.cta).setWarning().onClick(() => this.settle(true)))
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.settle(false)));
	}
}
