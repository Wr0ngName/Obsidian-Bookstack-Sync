import { App, Modal, Setting } from "obsidian";
import { changedLines, diffLines } from "../core/diff";
import type { Conflict, PlannedDeletion, Resolution } from "../core/engine";
import type { SyncDirection } from "../settings";

/** This plugin's dialogs that are open: all closed when the plugin unloads (see closeAllDialogs). */
const openDialogs = new Set<Modal>();

/** Called by every dialog of the plugin when it opens / closes. */
export function trackDialog(m: Modal, open: boolean): void {
	if (open) openDialogs.add(m);
	else openDialogs.delete(m);
}

/** Close every open dialog (plugin unloading): a question left open would act on a stopped plugin. */
export function closeAllDialogs(): void {
	for (const m of Array.from(openDialogs)) m.close();
}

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
		trackDialog(this, false);
		this.contentEl.empty();
		if (!this.settled) {
			this.settled = true;
			this.resolver(this.fallback);
		}
	}

	openAndWait(): Promise<T> {
		trackDialog(this, true);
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
		const s = new Setting(contentEl).setClass("bsync-buttons");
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

/**
 * Side-by-side diff of the two versions: Obsidian on the left, BookStack on the right, lines
 * aligned; changed lines with the differing words marked, lines on one side only coloured,
 * long unchanged stretches folded. On phones the two sides are stacked per line.
 */
function renderDiff(parent: HTMLElement, localText: string, remoteText: string): void {
	const rows = diffLines(localText, remoteText);
	const n = changedLines(rows);
	parent.createEl("p", {
		text: n === 0 ? "The two versions differ only in spaces or line endings." : `${n} line(s) differ — marked below.`,
		cls: "setting-item-description",
	});
	const table = parent.createDiv({ cls: "bsync-diff" });
	const head = table.createDiv({ cls: "bsync-diff-row bsync-diff-head" });
	head.createDiv({ text: "Obsidian", cls: "bsync-diff-cell" });
	head.createDiv({ text: "BookStack", cls: "bsync-diff-cell" });
	for (const r of rows) {
		if (r.kind === "fold") {
			table.createDiv({ text: `… ${r.hidden} unchanged line(s) …`, cls: "bsync-diff-fold" });
			continue;
		}
		const row = table.createDiv({ cls: `bsync-diff-row bsync-diff-${r.kind}` });
		for (const [side, label] of [
			[r.left, "Obsidian"],
			[r.right, "BookStack"],
		] as const) {
			const cell = row.createDiv({ cls: side ? "bsync-diff-cell" : "bsync-diff-cell bsync-diff-empty" });
			cell.setAttribute("data-side", label);
			for (const s of side ?? []) cell.createSpan({ text: s.text, cls: s.diff && r.kind === "change" ? "bsync-diff-mark" : "" });
		}
	}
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
		renderDiff(contentEl, c.localText, c.remoteText);
		// remaining: how many more conflicts follow (-1: unknown — "Sync now" finds them one by one)
		if (this.remaining !== 0) {
			new Setting(contentEl)
				.setName(
					this.remaining > 0
						? `Apply to the ${this.remaining} other conflict(s) of this sync`
						: "Apply to any other conflict this sync finds",
				)
				.addToggle((t) => t.setValue(false).onChange((v) => (this.applyToAll = v)));
		}
		new Setting(contentEl)
			.setClass("bsync-buttons")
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
			text: `${this.why ? this.why + " " : ""}Nothing below is deleted unless you confirm; everything else keeps syncing. Deleted BookStack items go to its recycle bin; deleted notes follow Obsidian's "Deleted files" setting.`,
		});
		const list = contentEl.createEl("ul");
		const shown = this.plan.slice(0, 30);
		for (const p of shown) {
			const where = p.side === "remote" ? "in BookStack" : "in Obsidian";
			list.createEl("li", { text: `${p.type} "${p.path}" ${where}${p.count > 1 ? ` (${p.count} items)` : ""}` });
		}
		if (this.plan.length > shown.length) list.createEl("li", { text: `… and ${this.plan.length - shown.length} more` });
		new Setting(contentEl)
			.setClass("bsync-buttons")
			.addButton((b) => b.setButtonText("Delete").setDestructive().onClick(() => this.settle(true)))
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
		trackDialog(this, true);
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
		trackDialog(this, false);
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
			.setClass("bsync-buttons")
			.addButton((b) => b.setButtonText(this.cta).setDestructive().onClick(() => this.settle(true)))
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.settle(false)));
	}
}
