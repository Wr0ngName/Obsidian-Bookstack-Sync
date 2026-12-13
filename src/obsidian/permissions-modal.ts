import { App, Modal, Notice, Setting } from "obsidian";
import { trackDialog } from "./modals";
import { Action, actionsFor, PermissionsForm } from "../core/permissions";

const LABEL: Record<Action, string> = { view: "View", create: "Create", update: "Edit", delete: "Delete" };
const KIND: Record<string, string> = { bookshelf: "shelf", book: "book", chapter: "chapter", page: "page" };

/**
 * Edit the BookStack permissions of one synced item. Changes are applied to BookStack
 * when saving; closing the dialog discards them.
 */
export class PermissionsModal extends Modal {
	saving = false;

	constructor(
		app: App,
		readonly form: PermissionsForm,
		private readonly title: string,
		private readonly onSave: (form: PermissionsForm) => Promise<void>,
	) {
		super(app);
	}

	override onOpen(): void {
		trackDialog(this, true);
		this.render();
	}

	override onClose(): void {
		trackDialog(this, false);
		this.contentEl.empty();
	}

	/** Apply to BookStack; resolves once saved (or rejected), keeps the dialog open on failure. */
	async save(): Promise<boolean> {
		if (this.saving) return false;
		this.saving = true;
		try {
			await this.onSave(this.form);
			new Notice(`BookStack: permissions saved for ${this.title}.`);
			this.close();
			return true;
		} catch (e) {
			new Notice(`BookStack: could not save permissions — ${(e as Error).message}`, 10000);
			return false;
		} finally {
			this.saving = false;
		}
	}

	private render(): void {
		const { contentEl } = this;
		const f = this.form;
		const actions = actionsFor(f.type);
		contentEl.empty();
		contentEl.createEl("h3", { text: `BookStack permissions — ${KIND[f.type] ?? f.type} "${this.title}"` });
		if (f.owner) contentEl.createEl("p", { text: `Owner: ${f.owner}`, cls: "setting-item-description" });

		new Setting(contentEl)
			.setName("Everyone else: inherit")
			.setDesc(
				f.type === "bookshelf"
					? "Roles without their own row get the default permissions of their role."
					: "Roles without their own row get the permissions of the parent item.",
			)
			.addToggle((t) =>
				t.setValue(f.inheriting).onChange((v) => {
					f.setInheriting(v);
					this.render();
				}),
			);

		const table = contentEl.createEl("table", { cls: "bsync-permissions-table" });
		const head = table.createEl("tr");
		head.createEl("th", { text: "Role" });
		for (const a of actions) head.createEl("th", { text: LABEL[a] });
		head.createEl("th");

		const row = (name: string, flags: Record<Action, boolean>, onToggle: (a: Action, v: boolean) => void, disabled: boolean, onRemove?: () => void) => {
			const tr = table.createEl("tr");
			tr.createEl("td", { text: name });
			for (const a of actions) {
				const td = tr.createEl("td", { cls: "bsync-center" });
				const cb = td.createEl("input", { type: "checkbox" });
				cb.checked = flags[a];
				cb.disabled = disabled;
				cb.setAttribute("aria-label", `${name}: ${LABEL[a]}`);
				cb.addEventListener("change", () => {
					onToggle(a, cb.checked);
					this.render();
				});
			}
			const td = tr.createEl("td");
			if (onRemove) {
				const b = td.createEl("button", { text: "Remove" });
				b.addEventListener("click", () => {
					onRemove();
					this.render();
				});
			}
		};

		for (const r of f.roles) {
			row(r.name, r, (a, v) => f.setRole(r.roleId, a, v), false, () => f.removeRole(r.roleId));
		}
		row(
			f.inheriting ? "Everyone else (inherited)" : "Everyone else",
			f.fallback,
			(a, v) => f.setFallback(a, v),
			f.inheriting,
		);

		const addable = f.addableRoles();
		if (addable.length > 0) {
			let chosen = String(addable[0].id);
			new Setting(contentEl)
				.setName("Give a role its own permissions")
				.addDropdown((d) => {
					for (const r of addable) d.addOption(String(r.id), r.display_name);
					d.setValue(chosen).onChange((v) => (chosen = v));
				})
				.addButton((b) =>
					b.setButtonText("Add").onClick(() => {
						const role = addable.find((r) => String(r.id) === chosen);
						if (role) f.addRole(role);
						this.render();
					}),
				);
		} else if (f.availableRoles === null) {
			contentEl.createEl("p", {
				text: "Adding other roles requires the API token's user to have the \"Manage roles\" permission in BookStack.",
				cls: "setting-item-description",
			});
		}

		contentEl.createEl("p", {
			text: "Admins always have full access. Changes apply in BookStack immediately when saved; they are not stored in your notes.",
			cls: "setting-item-description",
		});
		new Setting(contentEl)
			.setClass("bsync-buttons")
			.addButton((b) =>
				b
					.setButtonText("Save")
					.setCta()
					.setDisabled(!f.dirty)
					.onClick(() => void this.save()),
			)
			.addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
	}
}
