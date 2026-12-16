import { Menu, normalizePath, Notice, Platform, Plugin, TAbstractFile, TFile, TFolder } from "obsidian";
import { ApiRole, BookStackClient, BookStackError, validateBaseUrl } from "./core/bookstack-api";
import { PermissionsForm } from "./core/permissions";
import { Conflict, PlannedDeletion, Resolution, runSync, SyncReport } from "./core/engine";
import { hashText, migrateLegacyFooter, visibleHash } from "./core/content";
import { ConsoleLogger } from "./core/logger";
import { SyncScheduler } from "./core/scheduler";
import { loadState, StateStore } from "./core/state";
import { ObsidianVault, obsidianTransport, SelfOps } from "./obsidian/adapters";
import { closeAllDialogs, ConfirmDeletionModal, ConfirmModal, ConflictModal, FirstRunModal, ReportModal } from "./obsidian/modals";
import { PermissionsModal } from "./obsidian/permissions-modal";
import { BookStackSyncSettingTab } from "./obsidian/settings-tab";
import { Layout, normalizeRoot, parentFolder, RootedVault, rootAfterRename } from "./core/rooted-vault";
import { ShelfMarker } from "./obsidian/shelf-marker";
import { NoteStatus, noteStatus } from "./core/note-status";
import { ignoreMatcher, isIgnoredPath, rebase } from "./core/names";
import { BookStackSyncSettings, isInTargets, legacyTokenSecret, normalizeSettings } from "./settings";

/** The sync data shared by all devices up to 1.1.2 (adopted once by each device, see loadStateFile). */
const SHARED_STATE_FILE = "bookstack-sync.json";
/** This device's id, kept in Obsidian's per-device local storage (never in the vault). */
const DEVICE_KEY = "bookstack-sync-device";
/** Name the API token secret gets in Obsidian's secret storage when moved out of data.json. */
const TOKEN_SECRET_NAME = "bookstack-sync-token";

export default class BookStackSyncPlugin extends Plugin {
	override settings!: BookStackSyncSettings;
	syncState = new StateStore();
	private readonly logger = new ConsoleLogger();
	private readonly selfOps = new SelfOps();
	private scheduler!: SyncScheduler;
	private statusEl!: HTMLElement;
	private intervalId: number | null = null;
	private layoutReady = false;
	private interactiveRequested = false;
	/** the tag-line conversion is running: syncs wait for it */
	private converting = false;
	private lastReport: SyncReport | null = null;
	private lastErrorShown = "";
	/** problems already notified by a background sync (to notify only new ones) */
	private lastProblemSig = "";
	/** the configuration problem last shown in a notice (shown again only when it changes) */
	private lastConfigNotice = "";
	private settingTab: BookStackSyncSettingTab | null = null;
	/** Set when the plugin unloads: a running sync stops, nothing more is shown or saved to settings. */
	private unloading = false;
	private ignoreCache: { key: string; match: (name: string) => boolean } | null = null;
	/** mobile (no status bar): when what is waiting was last shown in a notice */
	private lastWaitingNotice = 0;

	// Decisions asked for after an AUTOMATIC sync (the dialog opens once that sync is over, so
	// syncing goes on meanwhile). An answer is applied by the follow-up sync only if it is still
	// about exactly what was shown; "Cancel"/"Skip" is not asked again until it changes (or "Sync now").
	// per deletion list (a run can plan two: normal deletions, then folders emptied during the run)
	private approvedDeletionSigs = new Set<string>();
	private dismissedDeletionSigs = new Set<string>();
	private deletionDialogOpen = false;
	private conflictAnswers = new Map<string, Resolution>();
	private dismissedConflicts = new Set<string>();
	private conflictDialogOpen = false;
	private noteStatusEl!: HTMLElement;
	private saveChain: Promise<void> = Promise.resolve();
	private stateSaveTimer: number | null = null;
	/** Folder moves just handled: the per-item events that follow are covered by them. */
	private recentFolderMoves: { from: string; to: string; until: number }[] = [];
	/** Moves of the sync folder or of shelf folders just followed: where the shelves were before. */
	private recentLayoutMoves: { before: Layout; until: number }[] = [];
	private readonly marker = new ShelfMarker();

	// ================================================================ lifecycle

	override async onload(): Promise<void> {
		await this.loadSettings();
		this.deviceId = this.loadDeviceId();
		await this.loadStateFile();

		this.scheduler = new SyncScheduler(
			() => this.syncOnce(),
			(e) => this.handleError(e),
			{ setTimeout: (fn, ms) => window.setTimeout(fn, ms), clearTimeout: (h) => window.clearTimeout(h as number) },
		);

		this.noteStatusEl = this.addStatusBarItem();
		this.registerDomEvent(this.noteStatusEl, "click", () => {
			const st = this.currentNoteStatus();
			if (st) new Notice(`BookStack Sync: ${st.detail}`, 10000);
		});
		this.registerEvent(this.app.workspace.on("file-open", () => this.updateNoteStatus()));
		this.statusEl = this.addStatusBarItem();
		this.statusEl.addClass("mod-clickable");
		this.statusEl.setAttribute("aria-label", "BookStack sync — click to sync now");
		this.registerDomEvent(this.statusEl, "click", () => void this.syncNow());
		this.setStatus("idle");
		// Mobile has no status bar: coming back to Obsidian repeats what is waiting (if anything).
		const doc = typeof activeDocument !== "undefined" ? activeDocument : undefined; // (absent in headless tests)
		if (doc) {
			this.registerDomEvent(doc, "visibilitychange", () => {
				if (doc.visibilityState === "visible") this.remindWaiting();
			});
			// the mark on synced shelf folders in the file explorer, also in pop-out windows
			this.marker.attach(doc);
			this.registerEvent(this.app.workspace.on("window-open", (w) => this.marker.attach(w.doc)));
			this.registerEvent(this.app.workspace.on("window-close", (w) => this.marker.forget(w.doc)));
			this.updateShelfMarker();
		}

		this.addCommand({ id: "batch-sync-notes", name: "Sync now", callback: () => void this.syncNow() });
		this.addCommand({ id: "show-last-report", name: "Show last sync report", callback: () => this.showReport() });
		this.addCommand({
			id: "bookstack-permissions",
			name: "BookStack permissions of the current note",
			checkCallback: (checking) => {
				const f = this.app.workspace.getActiveFile();
				if (!f || !this.syncState.getByPath(this.rel(f.path))) return false;
				if (!checking) void this.openPermissions(f.path);
				return true;
			},
		});
		// right-click on a synced note or folder
		this.registerEvent(
			this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
				if (!this.syncState.getByPath(this.rel(file.path))) return;
				menu.addItem((item) =>
					item
						.setTitle("BookStack permissions…")
						.setIcon("lock")
						.onClick(() => void this.openPermissions(file.path)),
				);
			}),
		);

		this.settingTab = new BookStackSyncSettingTab(this.app, this);
		this.addSettingTab(this.settingTab);

		this.registerEvent(this.app.vault.on("rename", (f, oldPath) => this.onRename(f, oldPath)));
		// the settings list the shelf folders: kept up to date (Obsidian shows the list as last built)
		const folderEvent = (f: TAbstractFile, oldPath?: string) => {
			if (f instanceof TFolder && (this.listedInSettings(f.path) || (oldPath !== undefined && this.listedInSettings(oldPath)))) this.refreshSettingTab();
		};
		this.registerEvent(this.app.vault.on("create", (f) => folderEvent(f)));
		this.registerEvent(this.app.vault.on("delete", (f) => folderEvent(f)));
		this.registerEvent(this.app.vault.on("rename", (f, oldPath) => folderEvent(f, oldPath)));
		this.registerEvent(this.app.vault.on("modify", (f) => this.onLocalChange(f.path)));
		this.registerEvent(
			this.app.vault.on("create", (f) => {
				this.noteSeen(f, "appeared");
				this.onLocalChange(f.path);
				this.warnIfUnsyncable(f.path);
			}),
		);
		this.registerEvent(
			this.app.vault.on("delete", (f) => {
				this.noteSeen(f, "vanished");
				this.onLocalChange(f.path);
			}),
		);

		// The vault index is only complete once the layout is ready: syncing earlier
		// would see a partial vault and could treat missing notes as deleted.
		this.app.workspace.onLayoutReady(() => this.background(this.afterLayoutReady(), "could not start"));
	}

	override onunload(): void {
		// a running sync stops at its next item (isCancelled), and its open questions are closed
		// (answered "keep everything" / "skip"): nothing acts on a stopped plugin
		this.unloading = true;
		closeAllDialogs();
		this.marker.detach();
		if (this.unsyncableTimer !== null) window.clearTimeout(this.unsyncableTimer);
		if (this.settingTabTimer !== null) window.clearTimeout(this.settingTabTimer);
		void this.scheduler?.dispose();
		this.clearInterval();
		if (this.stateSaveTimer !== null) window.clearTimeout(this.stateSaveTimer);
		this.saveStateNow().catch(() => undefined); // a failure is already logged
	}

	/**
	 * data.json changed on disk (e.g. synced from another device): use it, instead of later
	 * writing the old settings back over it.
	 */
	override async onExternalSettingsChange(): Promise<void> {
		await this.loadSettings();
		this.applySchedule();
		this.settingTab?.update();
		this.updateNoteStatus();
	}

	/** A background task whose failure must still be seen (never an unhandled rejection). */
	background(task: Promise<unknown>, what: string): void {
		task.catch((e: unknown) => {
			const msg = e instanceof Error ? e.message : String(e);
			this.logger.error(`${what}: ${msg}`, e);
			new Notice(`BookStack Sync: ${what} — ${msg}`, 10000);
		});
	}

	private ignoredName(): (name: string) => boolean {
		const key = JSON.stringify(this.settings.ignorePatterns);
		if (this.ignoreCache?.key !== key) this.ignoreCache = { key, match: ignoreMatcher(this.settings.ignorePatterns) };
		return this.ignoreCache.match;
	}

	private async afterLayoutReady(): Promise<void> {
		this.layoutReady = true;
		if (!this.settings.hasRunBefore) {
			const choice = await new FirstRunModal(this.app).openAndWait();
			if (choice !== null) {
				this.settings.syncDirection = choice;
				this.settings.hasRunBefore = true;
				await this.saveSettings();
				if (this.settings.syncTargets.length === 0 && choice !== "none") {
					new Notice("BookStack Sync: now select the shelves to sync in the plugin settings.", 10000);
				}
			}
		}
		this.applySchedule();
		if (this.isLive()) this.scheduler.request(3000);
	}

	// ================================================================ settings

	async loadSettings(): Promise<void> {
		const raw: unknown = await this.loadData();
		this.settings = normalizeSettings(raw);
		this.logger.level = this.settings.logLevel;
		this.updateShelfMarker();
		const legacy = legacyTokenSecret(raw);
		if (legacy) await this.moveTokenSecretOutOfVault(legacy);
	}

	/**
	 * Earlier versions kept the API token secret in plain text in data.json, which travels with
	 * the vault (Obsidian Sync, git, backups). It goes into Obsidian's secret storage on this
	 * device (outside the vault) and data.json keeps only its name. Another device that receives
	 * this data.json before updating its own has no copy: it says so and asks for the token once.
	 */
	private async moveTokenSecretOutOfVault(secret: string): Promise<void> {
		const store = this.app.secretStorage;
		const fits = (name: string) => (store.getSecret(name) ?? secret) === secret; // free, or already this secret
		let name = this.settings.apiTokenSecretName;
		if (!name || !fits(name)) {
			name = TOKEN_SECRET_NAME;
			for (let i = 2; !fits(name); i++) name = `${TOKEN_SECRET_NAME}-${i}`;
		}
		const alreadyThere = store.getSecret(name) === secret;
		store.setSecret(name, secret);
		this.settings.apiTokenSecretName = name;
		await this.saveData(this.settings); // without the plain-text secret
		if (!alreadyThere) {
			new Notice(
				`BookStack Sync: the API token secret is no longer kept in the vault (it was in plain text in the plugin's data.json). It is now in Obsidian's secret storage on this device, named "${name}". Another device that syncs this vault may ask for it once.`,
				15000,
			);
		}
	}

	/** The API token secret from Obsidian's secret storage on this device ("" if not there). */
	tokenSecret(): string {
		const name = this.settings.apiTokenSecretName;
		return name ? (this.app.secretStorage.getSecret(name) ?? "") : "";
	}

	async saveSettings(): Promise<void> {
		this.settings = normalizeSettings(this.settings);
		this.logger.level = this.settings.logLevel;
		this.updateShelfMarker();
		// what the settings tab lists changed (not on every setting: that would redraw it each time)
		const shelves = JSON.stringify([this.settings.syncRoot, this.settings.syncTargets, this.settings.shelfFolders]);
		if (shelves !== this.listedShelves) {
			this.listedShelves = shelves;
			this.refreshSettingTab();
		}
		await this.saveData(this.settings);
		this.applySchedule();
	}

	makeClient(): BookStackClient {
		return new BookStackClient({
			baseUrl: this.settings.baseUrl,
			tokenId: this.settings.apiTokenId,
			tokenSecret: this.tokenSecret(),
			transport: obsidianTransport,
			logger: this.logger,
			sleep: (ms) => new Promise((r) => window.setTimeout(r, ms)),
		});
	}

	private isLive(): boolean {
		return this.settings.syncMode === "live" && this.settings.syncDirection !== "none";
	}

	private applySchedule(): void {
		this.clearInterval();
		if (!this.layoutReady || !this.isLive()) return;
		this.intervalId = window.setInterval(() => this.scheduler.request(0), this.settings.pullIntervalSec * 1000);
	}

	private clearInterval(): void {
		if (this.intervalId !== null) {
			window.clearInterval(this.intervalId);
			this.intervalId = null;
		}
	}

	// ================================================================== events

	/** Where the shelves are: the sync folder, and the shelves placed elsewhere. */
	layout(): Layout {
		return new Layout(this.settings.syncRoot, this.settings.shelfFolders);
	}

	/** Vault path → path starting with its shelf's name ("/…" when outside every shelf). */
	rel(vaultPath: string): string {
		return this.layout().toEngine(vaultPath);
	}

	/**
	 * The same, for a path that existed before a move of the shelves just followed: it was in
	 * a shelf as they were then.
	 */
	private relBefore(oldVaultPath: string): string {
		const now = this.rel(oldVaultPath);
		if (isInTargets(now, this.settings.syncTargets)) return now;
		for (const m of [...this.recentLayoutMoves].reverse()) {
			const was = m.before.toEngine(oldVaultPath);
			if (!was.startsWith("/")) return was;
		}
		return now;
	}

	private settingTabTimer: number | null = null;
	private listedShelves = "";

	/** A folder the settings tab lists: one directly in the sync folder, or a shelf folder. */
	private listedInSettings(folderPath: string): boolean {
		const layout = this.layout();
		return parentFolder(folderPath) === this.settings.syncRoot || this.settings.syncTargets.some((t) => layout.shelfFolder(t) === folderPath);
	}

	/** Rebuild the settings tab's list soon (once for a burst of changes, e.g. a large folder moved). */
	private refreshSettingTab(): void {
		if (!this.layoutReady || this.settingTabTimer !== null) return;
		this.settingTabTimer = window.setTimeout(() => {
			this.settingTabTimer = null;
			const tab = this.settingTab?.containerEl;
			// never under the user's typing: once they leave the field
			const typing = tab?.ownerDocument?.activeElement;
			if (typing && typing.tagName === "INPUT" && tab?.contains(typing)) {
				this.refreshSettingTab();
				return;
			}
			if (!this.unloading) this.settingTab?.update();
		}, 200);
	}

	private updateShelfMarker(): void {
		const layout = this.layout();
		this.marker.show(this.settings.syncTargets.map((t) => layout.shelfFolder(t)));
	}

	private isFolder(vaultPath: string): boolean {
		return this.app.vault.getAbstractFileByPath(vaultPath) instanceof TFolder;
	}

	/**
	 * A note of the synced shelves disappeared or appeared (when: so the sync can tell a move
	 * made by another program, seen as both at once, from a deletion — see the engine's couldBeMove).
	 */
	private noteSeen(f: TAbstractFile, what: "vanished" | "appeared"): void {
		if (!this.layoutReady || !(f instanceof TFile) || f.extension !== "md") return; // startup lists every file as "created"
		const rel = this.rel(f.path);
		if (!isInTargets(rel, this.settings.syncTargets) || this.selfOps.isOwnChange(f.path)) return;
		if (what === "vanished") this.syncState.noteVanished(rel, Date.now());
		else this.syncState.noteAppeared(rel, Date.now());
		this.scheduleStateSave();
	}

	private onLocalChange(path: string): void {
		if (!this.layoutReady || !this.isLive()) return;
		if (!isInTargets(this.rel(path), this.settings.syncTargets)) return;
		if (this.selfOps.isOwnChange(path)) return; // our own write
		this.scheduler.request(this.settings.debounceSec * 1000);
	}

	private onRename(file: TAbstractFile, oldPath: string): void {
		if (this.selfOps.isOwnRename(oldPath, file.path)) return;
		// The sync folder or a shelf folder (or a folder containing them) moved or was renamed:
		// followed. Paths in a shelf start with its name, so nothing inside it changes.
		if (this.followShelves(oldPath, file.path)) return;
		// The remaining per-file events of such a move: the item keeps its place in its shelf,
		// so it is not a rename at all.
		this.recentLayoutMoves = this.recentLayoutMoves.filter((m) => m.until > Date.now());
		const layout = this.layout();
		if (
			this.recentLayoutMoves.some((m) => {
				const before = m.before.toEngine(oldPath);
				return !before.startsWith("/") && before === layout.toEngine(file.path);
			})
		) {
			return;
		}
		const oldRel = this.relBefore(oldPath);
		const newRel = this.rel(file.path);
		// A folder move is one event for the folder, then one per item in it: those are already
		// covered by the folder's (every record and hint follows the folder), so they are not
		// handled one by one — moving a large folder must not rescan everything per file.
		this.recentFolderMoves = this.recentFolderMoves.filter((m) => m.until > Date.now());
		if (this.recentFolderMoves.some((m) => rebase(oldRel, m.from, m.to) === newRel && oldRel !== m.from)) {
			if (file instanceof TFile) this.warnIfUnsyncable(file.path);
			return;
		}
		if (file instanceof TFolder) this.recentFolderMoves.push({ from: oldRel, to: newRel, until: Date.now() + 10000 });
		// embedded files follow moves made in Obsidian (inside or outside the sync folder)
		this.syncState.relocateAssets(oldRel, newRel);
		if (this.syncState.dirty) this.scheduleStateSave();
		const targets = this.settings.syncTargets;
		if (isInTargets(oldRel, targets) || isInTargets(newRel, targets)) {
			this.syncState.addHint(oldRel, newRel);
			this.scheduleStateSave();
			this.onLocalChange(file.path);
		}
		if (file instanceof TFile) this.warnIfUnsyncable(file.path);
		this.updateNoteStatus();
	}

	/**
	 * Follows the sync folder and the shelf folders through a rename in the vault (by the user,
	 * or by "Location" in the settings). A shelf folder moved elsewhere keeps syncing there; one
	 * renamed renames its shelf (as before). True if anything moved.
	 */
	private followShelves(oldPath: string, newPath: string): boolean {
		const s = this.settings;
		const before = this.layout();
		const isFolder = (p: string) => this.isFolder(p);
		const root = rootAfterRename(s.syncRoot, oldPath, newPath, isFolder) ?? s.syncRoot;
		const places: Record<string, string> = {};
		const renamed: [string, string][] = [];
		const moved: string[] = [];
		const targets = s.syncTargets.map((t) => {
			const placed = before.places.has(t);
			const folder = rootAfterRename(before.shelfFolder(t), oldPath, newPath, isFolder);
			if (folder === null) {
				// not this folder: its location may have moved (even before the shelf folder exists)
				if (placed) {
					const was = s.shelfFolders[t];
					const parent = rootAfterRename(was, oldPath, newPath, isFolder) ?? was;
					if (parent !== was) moved.push(t);
					places[t] = parent;
				}
				return t;
			}
			const name = folder.slice(folder.lastIndexOf("/") + 1);
			const parent = parentFolder(folder);
			if (name !== t) renamed.push([t, name]);
			// (in the sync folder, following it, is not a move of the shelf: the sync folder's is said)
			if (parent !== before.parentOf(t) && (placed || parent !== root)) moved.push(name);
			if (parent !== root) places[name] = parent;
			return name;
		});
		if (root === s.syncRoot && renamed.length === 0 && moved.length === 0) return false;
		this.recentLayoutMoves.push({ before, until: Date.now() + 60000 });
		const rootMoved = root !== s.syncRoot;
		s.syncRoot = root;
		s.syncTargets = targets;
		s.shelfFolders = places;
		for (const [from, to] of renamed) {
			// the engine renames the shelf; the per-item events that follow are covered by this one
			this.syncState.addHint(from, to);
			this.recentFolderMoves.push({ from, to, until: Date.now() + 10000 });
		}
		this.background(this.saveSettings(), "could not save the settings");
		this.settingTab?.update();
		if (rootMoved) new Notice(`BookStack Sync: sync folder is now "${root}".`);
		const layout = this.layout();
		for (const shelf of moved) {
			const where = layout.parentOf(shelf);
			new Notice(`BookStack Sync: shelf "${shelf}" now syncs from "${layout.shelfFolder(shelf)}"${where === root ? " (in the sync folder)" : ""}.`);
		}
		if (renamed.length > 0) {
			this.scheduleStateSave();
			this.onLocalChange(newPath);
		}
		this.updateNoteStatus();
		return true;
	}

	/** Where the note at `vaultPath` stands with BookStack (null: not BookStack's business). */
	noteStatusFor(vaultPath: string): NoteStatus | null {
		const rel = this.rel(vaultPath);
		// the same rule as the sync (names.ts): anything below a hidden or ignored folder is skipped too
		const ignored = isIgnoredPath(rel, this.ignoredName());
		return noteStatus({
			rel,
			hasSyncFolder: this.settings.syncRoot !== "",
			targets: this.settings.syncTargets,
			linked: this.syncState.getByPath(rel) !== undefined,
			refusals: this.syncState.refusalsFor(rel),
			notSynced: (this.lastReport?.notSynced ?? []).filter((n) => n.path === rel).map((n) => n.reason),
			ignored,
		});
	}

	private currentNoteStatus(): NoteStatus | null {
		const f = this.app.workspace.getActiveFile();
		return f ? this.noteStatusFor(f.path) : null;
	}

	/** Status bar: where the active note stands with BookStack. */
	updateNoteStatus(): void {
		if (!this.noteStatusEl) return;
		const st = this.settings.syncDirection === "none" ? null : this.currentNoteStatus();
		this.noteStatusEl.setText(st ? (st.kind === "synced" || st.kind === "pending" ? st.text : `⚠ ${st.text}`) : "");
		this.noteStatusEl.setAttribute("aria-label", st ? st.detail : "");
	}

	/** Tell the user right away when a note lands where it can never be synced. */
	private warnIfUnsyncable(vaultPath: string): void {
		// (the sync itself only ever creates notes where they can sync, so no self-check needed)
		if (!this.layoutReady || this.settings.syncDirection === "none" || this.settings.syncDirection === "pull") return;
		const st = this.noteStatusFor(vaultPath);
		if (st?.kind !== "unsyncable") return;
		// a folder move renames every note inside it: one notice for the lot, not one each
		this.unsyncableQueue.push({ name: vaultPath.split("/").pop() ?? vaultPath, detail: st.detail });
		if (this.unsyncableTimer === null) this.unsyncableTimer = window.setTimeout(() => this.flushUnsyncable(), 300);
	}

	private unsyncableQueue: { name: string; detail: string }[] = [];
	private unsyncableTimer: number | null = null;

	private flushUnsyncable(): void {
		this.unsyncableTimer = null;
		const q = this.unsyncableQueue;
		this.unsyncableQueue = [];
		if (q.length === 0) return;
		if (q.length === 1) {
			new Notice(`BookStack Sync: "${q[0].name}" will not be synced — ${q[0].detail}`, 10000);
			return;
		}
		const names =
			q
				.slice(0, 3)
				.map((x) => `"${x.name}"`)
				.join(", ") + (q.length > 3 ? ` and ${q.length - 3} more` : "");
		const details = Array.from(new Set(q.map((x) => x.detail)));
		new Notice(
			`BookStack Sync: ${q.length} notes will not be synced (${names}) — ${details.length === 1 ? details[0] : "open one of them to see why."}`,
			10000,
		);
	}

	/** A folder typed in the settings: its exact path ("" = vault root), or why it cannot be used. */
	private typedFolder(input: string): { path: string } | { error: string } {
		const norm = normalizeRoot(input);
		if (norm === null) return { error: `"${input}" is not a valid folder path (no "..", no hidden folders).` };
		if (norm === "") return { path: "" };
		const match = this.app.vault.getAllLoadedFiles().find((f) => f instanceof TFolder && f.path.toLowerCase() === norm.toLowerCase());
		return match ? { path: match.path } : { error: `Folder "${norm}" does not exist in this vault.` }; // exact casing
	}

	/** Validate and set the sync folder (from the settings tab). Returns an error message or null. */
	async setSyncRoot(input: string): Promise<string | null> {
		const typed = this.typedFolder(input);
		if ("error" in typed) return typed.error;
		const root = typed.path;
		if (root === this.settings.syncRoot) return null;
		const problem = new Layout(root, this.settings.shelfFolders).problem(this.settings.syncTargets);
		if (problem) return problem.charAt(0).toUpperCase() + problem.slice(1) + ".";
		if (this.scheduler.busy) return "A sync is running; try again when it has finished.";
		this.settings.syncRoot = root;
		// a shelf placed in what is now the sync folder is simply in the sync folder
		for (const [shelf, parent] of Object.entries(this.settings.shelfFolders)) if (parent === root) delete this.settings.shelfFolders[shelf];
		// Links are relative to the sync folder: if this points at different content, linked notes
		// would look deleted. The next sync therefore confirms every deletion, whatever the threshold.
		if (this.syncState.size > 0) this.settings.confirmNextDeletions = true;
		await this.saveSettings();
		return null;
	}

	/**
	 * Settings → a shelf's location: moves its folder there (exactly like moving it in the file
	 * explorer, which is followed); "" = the sync folder, "/" = the vault root. Returns an error
	 * message or null.
	 */
	async setShelfLocation(shelf: string, input: string): Promise<string | null> {
		const s = this.settings;
		if (!s.syncTargets.includes(shelf)) return `"${shelf}" is not a synced shelf.`;
		let parent = s.syncRoot;
		if (input.trim() !== "") {
			const typed = this.typedFolder(input);
			if ("error" in typed) return typed.error;
			parent = typed.path;
		}
		const from = this.layout().shelfFolder(shelf);
		const places = { ...s.shelfFolders };
		if (parent === s.syncRoot) delete places[shelf];
		else places[shelf] = parent;
		const after = new Layout(s.syncRoot, places);
		const to = after.shelfFolder(shelf);
		if (to === from) return null;
		const problem = after.problem(s.syncTargets);
		if (problem) return problem.charAt(0).toUpperCase() + problem.slice(1) + ".";
		if (this.scheduler.busy) return "A sync is running; try again when it has finished.";
		const folder = this.app.vault.getAbstractFileByPath(from);
		if (folder instanceof TFolder) {
			if (this.app.vault.getAbstractFileByPath(to)) return `"${to}" already exists: move or rename it first.`;
			await this.app.fileManager.renameFile(folder, to); // followed like a move in the file explorer
			if (this.layout().shelfFolder(shelf) === to) return null;
		}
		s.shelfFolders = places;
		await this.saveSettings();
		this.updateNoteStatus();
		return null;
	}

	// ==================================================================== sync

	/** User-initiated sync: may open dialogs (conflicts, deletion confirmation). */
	async syncNow(): Promise<void> {
		this.interactiveRequested = true;
		await this.scheduler.runNow();
	}

	private async syncOnce(): Promise<void> {
		if (this.converting) {
			this.scheduler.request(3000); // after the conversion (a "Sync now" stays requested)
			return;
		}
		const interactive = this.interactiveRequested;
		this.interactiveRequested = false;
		const s = this.settings;
		if (!this.layoutReady) return;

		const problem = this.configProblem();
		if (problem) {
			this.setStatus("off", problem);
			// A token missing on this device (data.json synced from another one) is said even by
			// automatic syncs, once: phones have no status bar to show it.
			// and on phones (no status bar), any problem that stops syncing — except "disabled", a choice
			const missingHere = s.apiTokenSecretName !== "" && !this.tokenSecret();
			const sayOnce = missingHere || (Platform.isMobile && s.syncDirection !== "none");
			if (interactive || (sayOnce && problem !== this.lastConfigNotice)) {
				new Notice(`BookStack Sync: ${problem} (see plugin settings).`, 10000);
			}
			this.lastConfigNotice = problem;
			return;
		}
		this.lastConfigNotice = "";

		const direction = s.syncDirection as Exclude<typeof s.syncDirection, "none">;
		this.setStatus("syncing");
		let applyAll: Resolution | null = null;
		const heldDeletions: { plan: PlannedDeletion[]; total: number; sig: string }[] = [];
		const seenDeletionSigs = new Set<string>();
		const heldConflicts: Conflict[] = [];
		const seenConflicts = new Set<string>();

		const report = await runSync({
			api: this.makeClient(),
			vault: new RootedVault(new ObsidianVault(this.app, this.selfOps), this.layout()),
			state: this.syncState,
			targets: s.syncTargets,
			direction,
			deletionGuard: s.deletionGuard,
			confirmAllDeletions: s.confirmNextDeletions,
			// a manual "Sync now" retries what BookStack refused before (permissions may have changed)
			retryRefused: interactive,
			idProperty: s.idProperty,
			ignore: s.ignorePatterns,
			maxDownloadBytes: s.maxDownloadMB * 1024 * 1024,
			logger: this.logger,
			persist: () => this.saveStateNow(),
			isCancelled: () => this.unloading,
			resolveConflict: async (c) => {
				if (s.conflictPolicy !== "ask") return s.conflictPolicy;
				const key = conflictKey(c);
				seenConflicts.add(key);
				const answered = this.conflictAnswers.get(key);
				if (answered) {
					this.conflictAnswers.delete(key);
					return answered;
				}
				if (!interactive) {
					// asked right after this sync (unless already skipped as it is now)
					if (!this.dismissedConflicts.has(key)) heldConflicts.push(c);
					return "skip";
				}
				if (applyAll) return applyAll;
				const ans = await new ConflictModal(this.app, c, -1).openAndWait();
				if (ans.applyToAll) applyAll = ans.resolution;
				if (ans.resolution === "skip") this.dismissedConflicts.add(key);
				return ans.resolution;
			},
			confirmDeletions: async (plan, total) => {
				const sig = deletionSig(plan, total);
				seenDeletionSigs.add(sig);
				// confirmed in the dialog, and still exactly that list
				if (this.approvedDeletionSigs.delete(sig)) return true;
				if (!interactive) {
					if (!this.dismissedDeletionSigs.has(sig)) heldDeletions.push({ plan, total, sig });
					return false;
				}
				const ok = await new ConfirmDeletionModal(this.app, plan, total, this.deletionReason(plan)).openAndWait();
				if (ok) this.dismissedDeletionSigs.delete(sig);
				else this.dismissedDeletionSigs.add(sig);
				return ok;
			},
			onTargetRenamed: (from, to) => {
				this.settings.syncTargets = this.settings.syncTargets.map((t) => (t === from ? to : t));
				const places = this.settings.shelfFolders;
				if (this.layout().places.has(from)) {
					places[to] = places[from]; // a shelf renamed in BookStack stays where its folder is
					delete places[from];
				}
				this.background(this.saveSettings(), "could not save the settings");
				this.settingTab?.update();
			},
		});
		if (this.unloading) return; // stopped: no notices, no settings written by an unloaded plugin
		this.lastReport = report;
		if (report.goneTargets.length > 0) {
			// deleted on both sides: no longer selected (a same-named folder or shelf created later
			// must not start syncing by itself)
			const gone = new Set(report.goneTargets);
			this.settings.syncTargets = this.settings.syncTargets.filter((t) => !gone.has(t));
			await this.saveSettings();
			this.settingTab?.update();
			const names = report.goneTargets.map((t) => `"${t}"`).join(", ");
			new Notice(
				`BookStack Sync: shelf ${names} no longer exists in the vault or in BookStack — removed from the synced shelves.`,
				10000,
			);
		}
		this.lastErrorShown = "";
		// a dismissed decision that no longer comes up is forgotten (asked again if it returns)
		for (const sig of Array.from(this.dismissedDeletionSigs)) if (!seenDeletionSigs.has(sig)) this.dismissedDeletionSigs.delete(sig);
		for (const k of Array.from(this.dismissedConflicts)) if (!seenConflicts.has(k)) this.dismissedConflicts.delete(k);
		// a complete run with nothing left to confirm ends the "sync folder changed" caution
		if (s.confirmNextDeletions && report.skippedDeletions === 0 && report.errors.length === 0) {
			this.settings.confirmNextDeletions = false;
			await this.saveSettings();
		}

		for (const w of report.warnings) this.logger.warn(w);
		for (const e of report.errors) this.logger.error(`${e.path}: ${e.message}`);

		const parts: string[] = [];
		if (report.pushed + report.createdRemote) parts.push(`↑ ${report.pushed + report.createdRemote}`);
		if (report.pulled + report.createdLocal) parts.push(`↓ ${report.pulled + report.createdLocal}`);
		if (report.renamedOrMoved) parts.push(`${report.renamedOrMoved} moved/renamed`);
		if (report.downloaded) parts.push(`${report.downloaded} file(s) downloaded`);
		if (report.repairedLinks) parts.push(`${report.repairedLinks} image/file link(s) repaired so Obsidian finds the file`);
		if (report.idsWritten) parts.push(`${report.idsWritten} note(s) got their BookStack ID property`);
		if (report.renamedForLinks) {
			parts.push(`${report.renamedForLinks} note(s)/folder(s) with "#" renamed to "＃" so Obsidian can link to them (BookStack unchanged)`);
		}
		if (report.deletedLocal + report.deletedRemote) parts.push(`${report.deletedLocal + report.deletedRemote} deleted`);
		const problems = this.problemsOf(report);
		// background syncs repeat: only notify problems that are new since the last notice
		const problemSig = JSON.stringify([
			report.errors.map((e) => [e.path, e.message]),
			report.refused.map((r) => [r.path, r.op]),
			report.notSynced.map((n) => n.path),
			report.conflicts,
			report.skippedDeletions,
		]);
		const newProblems = problems.length > 0 && problemSig !== this.lastProblemSig;
		this.lastProblemSig = problemSig;

		if (interactive || parts.length > 0 || newProblems) {
			const all = [...parts, ...problems];
			const msg = all.length ? all.join(", ") : "everything up to date";
			new Notice(`BookStack Sync: ${msg}${problems.length ? this.problemHint(report) : ""}`, problems.length ? 10000 : 4000);
			if (problems.length) this.lastWaitingNotice = Date.now();
		}
		const problemCount =
			report.errors.length + report.refused.length + report.notSynced.length + report.conflicts + report.skippedDeletions;
		this.setStatus(problemCount ? "warn" : "ok", [...parts, ...problems].join(", "), problemCount);
		this.updateNoteStatus();

		// automatic sync: ask now (this sync is over, so syncing is not blocked while the dialog is open)
		if (heldDeletions.length > 0 && !this.deletionDialogOpen) void this.askHeldDeletion(heldDeletions);
		if (heldConflicts.length > 0 && !this.conflictDialogOpen) void this.askHeldConflicts(heldConflicts);
	}

	/** Why nothing can sync with the current settings, or null. */
	private configProblem(): string | null {
		const s = this.settings;
		if (s.syncDirection === "none") return "sync direction is set to Disabled";
		const url = validateBaseUrl(s.baseUrl);
		if (url) return url;
		if (!s.apiTokenId || !s.apiTokenSecretName) return "API token is not configured";
		if (!this.tokenSecret()) {
			return `the API token secret "${s.apiTokenSecretName}" is not stored on this device (Obsidian keeps secrets per device) — select or enter it in the plugin settings`;
		}
		if (s.syncTargets.length === 0) return "no shelves selected";
		// never sync against a missing folder: every note would look deleted
		const layout = this.layout();
		if (s.syncRoot !== "" && s.syncTargets.some((t) => !layout.places.has(t)) && !this.isFolder(s.syncRoot)) {
			return `sync folder "${s.syncRoot}" not found — nothing was synced`;
		}
		for (const t of s.syncTargets) {
			const where = layout.places.get(t) ?? "";
			if (where !== "" && !this.isFolder(where)) {
				return `folder "${where}" (where shelf "${t}" is) not found — nothing was synced; move the shelf's folder back or change its location in the plugin settings`;
			}
		}
		return layout.problem(s.syncTargets);
	}

	/** What the status bar's ⚠ stands for. */
	private problemsOf(report: SyncReport): string[] {
		const problems: string[] = [];
		if (report.conflicts) problems.push(`${report.conflicts} conflict(s) waiting for your decision`);
		if (report.skippedDeletions) problems.push(`${report.skippedDeletions} deletion(s) waiting for your confirmation`);
		if (report.refused.length) problems.push(`${report.refused.length} refused by BookStack`);
		if (report.notSynced.length) problems.push(`${report.notSynced.length} can't be synced where they are`);
		if (report.errors.length) problems.push(`${report.errors.length} error(s)`);
		return problems;
	}

	private problemHint(report: SyncReport): string {
		const decide = report.conflicts || report.skippedDeletions ? '"Sync now" to decide, ' : "";
		return ` — ${decide}"Show last sync report" for details`;
	}

	/** How long a reminder of what is waiting stays quiet after the previous one (mobile). */
	static readonly WAITING_REMINDER_MS = 30 * 60 * 1000;

	/**
	 * Mobile has no status bar to keep showing what is waiting (a cancelled deletion, a skipped
	 * conflict, refusals, errors): coming back to Obsidian shows it again in a notice, at most
	 * every 30 minutes. Nothing waiting, nothing shown.
	 */
	remindWaiting(now = Date.now()): void {
		if (!Platform.isMobile) return;
		// a configuration problem stops syncing altogether: that is what waits first
		const config = this.settings.syncDirection !== "none" ? this.configProblem() : null;
		if (config) {
			if (now - this.lastWaitingNotice < BookStackSyncPlugin.WAITING_REMINDER_MS) return;
			this.lastWaitingNotice = now;
			new Notice(`BookStack Sync: not syncing — ${config} (see plugin settings).`, 10000);
			return;
		}
		if (!this.lastReport) return;
		const problems = this.problemsOf(this.lastReport);
		if (problems.length === 0 || now - this.lastWaitingNotice < BookStackSyncPlugin.WAITING_REMINDER_MS) return;
		this.lastWaitingNotice = now;
		new Notice(`BookStack Sync: still waiting — ${problems.join(", ")}${this.problemHint(this.lastReport)}`, 10000);
	}

	/** Mobile: right after "Cancel"/"Skip", say what now waits (the status bar does it on desktop). */
	private noticeLeftWaiting(text: string): void {
		if (!Platform.isMobile) return;
		this.lastWaitingNotice = Date.now();
		new Notice(`BookStack Sync: ${text}`, 10000);
	}

	private deletionReason(plan: PlannedDeletion[]): string {
		if (this.settings.confirmNextDeletions) return "The sync folder was changed, so every deletion is confirmed once.";
		if (plan.some((p) => p.type === "bookshelf")) return "A whole shelf would be deleted.";
		return `This is more than your safety threshold (${this.settings.deletionGuard} items).`;
	}

	/** One dialog for every list an automatic sync held (shown together, answered together). */
	private async askHeldDeletion(lists: { plan: PlannedDeletion[]; total: number; sig: string }[]): Promise<void> {
		this.deletionDialogOpen = true;
		const plan = lists.flatMap((d) => d.plan);
		const total = lists.reduce((n, d) => n + d.total, 0);
		try {
			const ok = await new ConfirmDeletionModal(this.app, plan, total, this.deletionReason(plan)).openAndWait();
			for (const d of lists) {
				if (ok) {
					this.approvedDeletionSigs.add(d.sig);
					this.dismissedDeletionSigs.delete(d.sig);
				} else this.dismissedDeletionSigs.add(d.sig);
			}
			if (!ok) {
				this.noticeLeftWaiting(
					`nothing was deleted — ${total} deletion(s) wait for your confirmation; everything else keeps syncing. "Sync now" asks again.`,
				);
				return;
			}
		} finally {
			this.deletionDialogOpen = false;
		}
		await this.scheduler.runNow(); // applies it (only if the list is still the same)
	}

	private async askHeldConflicts(list: Conflict[]): Promise<void> {
		this.conflictDialogOpen = true;
		let decided = false;
		let skipped = 0;
		try {
			let applyAll: Resolution | null = null;
			for (let i = 0; i < list.length; i++) {
				const c = list[i];
				let res: Resolution = applyAll ?? "skip";
				if (!applyAll) {
					const ans = await new ConflictModal(this.app, c, list.length - i - 1).openAndWait();
					res = ans.resolution;
					if (ans.applyToAll) applyAll = ans.resolution;
				}
				const key = conflictKey(c);
				if (res === "skip") {
					this.dismissedConflicts.add(key);
					skipped++;
				} else {
					this.conflictAnswers.set(key, res);
					decided = true;
				}
			}
		} finally {
			this.conflictDialogOpen = false;
		}
		if (skipped > 0) {
			this.noticeLeftWaiting(
				`${skipped} conflict(s) skipped — those notes stay as they are on both sides and are not synced until you choose. "Sync now" asks again.`,
			);
		}
		if (decided) await this.scheduler.runNow(); // applies the answers (only to unchanged conflicts)
	}

	private handleError(e: unknown): void {
		if (this.unloading) return; // the sync was stopped because the plugin unloads
		const msg = e instanceof BookStackError || e instanceof Error ? e.message : String(e);
		this.logger.error(`sync aborted: ${msg}`, e);
		this.setStatus("error", msg);
		// Background runs repeat every interval: do not spam the same notice.
		if (msg !== this.lastErrorShown) {
			new Notice(`BookStack Sync failed: ${msg}`, 10000);
			this.lastErrorShown = msg;
		}
	}

	private setStatus(kind: "idle" | "syncing" | "ok" | "warn" | "error" | "off", detail = "", count = 0): void {
		if (!this.statusEl) return;
		const time = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
		const text = {
			idle: "BookStack",
			syncing: "BookStack ⟳",
			ok: `BookStack ✓ ${time}`,
			warn: `BookStack ⚠ ${count || ""} ${time}`.replace(/\s+/g, " "),
			error: "BookStack ✗",
			off: "BookStack ⏸",
		}[kind];
		this.statusEl.setText(text);
		this.statusEl.setAttribute("aria-label", detail ? `BookStack sync: ${detail}` : "BookStack sync — click to sync now");
	}

	private showReport(): void {
		const r = this.lastReport;
		if (!r) {
			new Notice("BookStack Sync: no sync has run yet.");
			return;
		}
		const sections = [
			{
				label: "Summary",
				items: [
					`pushed ${r.pushed}, pulled ${r.pulled}, created remotely ${r.createdRemote}, created locally ${r.createdLocal}`,
					`renamed/moved ${r.renamedOrMoved}, deleted remotely ${r.deletedRemote}, deleted locally ${r.deletedLocal}`,
					`linked ${r.linked}, conflicts skipped ${r.conflicts}, deletions awaiting confirmation ${r.skippedDeletions}`,
					`files downloaded ${r.downloaded}, file links repaired ${r.repairedLinks}, renamed for links ${r.renamedForLinks}, ID properties written ${r.idsWritten}`,
				],
			},
			{ label: "Errors", items: r.errors.map((e) => `${e.path}: ${e.message}`) },
			{
				label: "Refused by BookStack (permissions)",
				items: r.refused.map((x) => `${x.path}: ${x.message}${x.held ? " (not retried until it changes or you run Sync now)" : ""}`),
			},
			{ label: "Can't be synced where they are", items: r.notSynced.map((x) => `${x.path}: ${x.reason}`) },
			{ label: "Warnings", items: r.warnings },
		];
		// the dialog shows the first 200 of a list: the whole list goes to the console, whatever the log level
		for (const sec of sections) {
			if (sec.items.length > 200) console.warn(`[bookstack-sync] ${sec.label} (${sec.items.length}):\n${sec.items.join("\n")}`);
		}
		new ReportModal(this.app, "Last BookStack sync", sections).open();
	}

	// ============================================================= permissions

	/** Open the permissions dialog for a synced note/folder. Returns the dialog (null if not possible). */
	async openPermissions(path: string): Promise<PermissionsModal | null> {
		const entry = this.syncState.getByPath(this.rel(path));
		if (!entry) {
			new Notice("BookStack: this item is not synced with BookStack yet — run Sync now first.");
			return null;
		}
		// the connection itself first (e.g. the token secret is not stored on this device): said as such
		const connection =
			validateBaseUrl(this.settings.baseUrl) ??
			(!this.settings.apiTokenId || !this.settings.apiTokenSecretName
				? "API token is not configured"
				: !this.tokenSecret()
					? `the API token secret "${this.settings.apiTokenSecretName}" is not stored on this device — select or enter it in the plugin settings`
					: null);
		if (connection) {
			new Notice(`BookStack: cannot open permissions — ${connection}`, 10000);
			return null;
		}
		const api = this.makeClient();
		try {
			const current = await api.getPermissions(entry.type, entry.id);
			// Listing ALL roles needs BookStack's "Manage roles" permission, which a user who may
			// manage an item's permissions often lacks: then the dialog shows the roles already set
			// on the item (and says why others cannot be added) — it must still open.
			let roles: ApiRole[] | null = null;
			try {
				roles = await api.listRoles();
			} catch (e) {
				if (!(e instanceof BookStackError && (e.kind === "auth" || e.kind === "forbidden"))) throw e;
			}
			const form = new PermissionsForm(entry.type, current, roles);
			const modal = new PermissionsModal(this.app, form, entry.name, async (f) => {
				try {
					await api.setPermissions(entry.type, entry.id, f.toPayload());
				} catch (e) {
					if (e instanceof BookStackError && e.kind === "forbidden") {
						throw new Error("BookStack refused the change: the API token's user may not change the permissions of this item.");
					}
					throw e;
				}
			});
			modal.open();
			return modal;
		} catch (e) {
			// "forbidden" here: reading THIS item's permissions was refused; "auth": the token itself
			// (wrong, missing on this device, or no API access) — its message says which
			const msg =
				e instanceof BookStackError && e.kind === "forbidden"
					? `the API token's user may not manage the permissions of this ${entry.type === "bookshelf" ? "shelf" : entry.type} (in BookStack, that needs the "Manage all … permissions" role permission, or "Manage own" on items they own)`
					: (e as Error).message;
			new Notice(`BookStack: cannot open permissions — ${msg}`, 10000);
			return null;
		}
	}

	// =================================================================== state

	private deviceId = "";

	/** This device's id (created once): its sync data is its own, never another device's. */
	private loadDeviceId(): string {
		const known: unknown = this.app.loadLocalStorage(DEVICE_KEY);
		if (typeof known === "string" && /^[A-Za-z0-9-]{8,64}$/.test(known)) return known;
		const id =
			typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
				? crypto.randomUUID()
				: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
		this.app.saveLocalStorage(DEVICE_KEY, id);
		return id;
	}

	/**
	 * The sync data belongs to the device (as Syncthing's or Remotely Save's records do): what this
	 * device last synced. The plugin's folder is copied between devices by Obsidian Sync: each
	 * device keeps its own file there, and reads only its own.
	 */
	private stateFile(): string {
		return `bookstack-sync.${this.deviceId}.json`;
	}

	private statePath(): string {
		return normalizePath(`${this.manifest.dir}/${this.stateFile()}`);
	}

	private async loadStateFile(): Promise<void> {
		const a = this.app.vault.adapter;
		let p = this.statePath();
		let raw: string | null = null;
		let adopted = false;
		const readFrom = async (path: string): Promise<string | null> => {
			if (await a.exists(path)) return a.read(path);
			if (await a.exists(`${path}.tmp`)) return a.read(`${path}.tmp`); // crash between write and rename
			return null;
		};
		raw = await readFrom(p);
		if (raw === null) {
			// none of this device's own yet: the data shared by earlier versions (made here, or on
			// another device — unknown): used, but a note missing here is not taken for deleted until
			// a sync completes on this device
			p = normalizePath(`${this.manifest.dir}/${SHARED_STATE_FILE}`);
			raw = await readFrom(p);
			adopted = raw !== null;
		}
		const res = loadState(raw);
		if (res.corrupt && raw !== null) {
			const backup = normalizePath(`${this.manifest.dir}/bookstack-sync.corrupt-${Date.now()}.json`);
			await a.write(backup, raw);
			new Notice(`BookStack Sync: state file was unreadable; backed up to ${backup}. Items will be re-paired by path.`, 15000);
		}
		if (res.migratedFrom === 1 && raw !== null) {
			const backup = normalizePath(`${this.manifest.dir}/bookstack-sync.v1-backup.json`);
			if (!(await a.exists(backup))) await a.write(backup, raw);
			this.logger.info(`migrated v1 sync database (${res.state.size} links kept); backup at ${backup}`);
		}
		if (adopted && res.state.size > 0) {
			res.state.fromAnotherDevice = true;
			res.state.dirty = true;
			this.logger.info(`using the sync data shared by an earlier version (${res.state.size} links) as this device's own`);
		}
		this.syncState = res.state;
	}

	/** Atomic-ish save: write a temp file, then swap. Saves are serialised. */
	/**
	 * Write the sync data (links between notes and BookStack items). A failure (disk full, file
	 * locked by antivirus/sync tools…) is NOT hidden: the returned promise rejects, so the engine
	 * keeps the state as unsaved and stops the sync (going on would make changes in BookStack that
	 * could not be recorded); the error is logged and the next save tries again.
	 */
	saveStateNow(): Promise<void> {
		const json = JSON.stringify(this.syncState.toJSON(), null, 1);
		const save = this.saveChain
			.catch(() => undefined)
			.then(async () => {
				const a = this.app.vault.adapter;
				const p = this.statePath();
				const tmp = `${p}.tmp`;
				await a.write(tmp, json);
				if (await a.exists(p)) await a.remove(p);
				await a.rename(tmp, p);
			})
			.catch((e: unknown) => {
				const msg = e instanceof Error ? e.message : String(e);
				this.logger.error("could not save the sync data", e);
				throw new Error(`could not save the sync data (${this.stateFile()}): ${msg}`);
			});
		this.saveChain = save.catch(() => undefined); // the next save still runs after a failure
		return save;
	}

	private scheduleStateSave(): void {
		if (this.stateSaveTimer !== null) window.clearTimeout(this.stateSaveTimer);
		this.stateSaveTimer = window.setTimeout(() => {
			this.stateSaveTimer = null;
			this.background(this.saveStateNow(), "could not save the sync data");
		}, 1000);
	}

	/**
	 * Settings → "Move old Tags: lines into properties". Only on request: counts the notes that
	 * still end with the pre-1.0 "Tags: #…" line, asks, then moves just those tags into the
	 * tags property. Nothing else in the notes changes; BookStack is not modified.
	 */
	async convertTagLines(): Promise<void> {
		if (this.scheduler.busy || this.converting) {
			new Notice("BookStack Sync: a sync is running, try again when it has finished.");
			return;
		}
		this.converting = true; // no sync starts meanwhile
		try {
			const files = this.app.vault.getMarkdownFiles().filter((f) => isInTargets(this.rel(f.path), this.settings.syncTargets));
			const todo: TFile[] = [];
			for (const f of files) if (migrateLegacyFooter(await this.app.vault.cachedRead(f)) !== null) todo.push(f);
			if (todo.length === 0) {
				new Notice('BookStack Sync: no note uses the old "Tags:" line.');
				return;
			}
			const ok = await new ConfirmModal(
				this.app,
				"Move tags into properties?",
				`${todo.length} note(s) end with the older "Tags: #…" line. Their tags will be moved into the tags property; nothing else in these notes changes, and BookStack is not modified.`,
				"Move tags",
			).openAndWait();
			if (!ok) return;
			let done = 0;
			for (const f of todo) {
				let before = "";
				let after = "";
				this.selfOps.expectChange(f.path);
				await this.app.vault.process(f, (data) => {
					before = data;
					after = migrateLegacyFooter(data) ?? data;
					return after;
				});
				if (after === before) continue;
				done++;
				// same tags, same text: the note stays in sync (no push, no revision in BookStack)
				const e = this.syncState.getByPath(this.rel(f.path));
				if (e && e.hash === hashText(before)) {
					e.hash = hashText(after);
					e.mtime = f.stat.mtime;
					e.vhash = visibleHash(after);
					this.syncState.dirty = true;
				}
			}
			await this.saveStateNow();
			new Notice(`BookStack Sync: tags moved into properties in ${done} note(s).`);
		} finally {
			this.converting = false;
		}
	}

	async resetState(): Promise<void> {
		if (this.scheduler.busy) {
			new Notice("BookStack Sync: a sync is running, try again when it has finished.");
			return;
		}
		this.syncState = new StateStore();
		await this.saveStateNow();
		new Notice("BookStack Sync: sync state reset. The next sync re-pairs items by path.");
	}
}

/** Identifies a deletion list: an approval applies to exactly what was shown. */
function deletionSig(plan: PlannedDeletion[], total: number): string {
	return JSON.stringify([total, plan.map((p) => [p.side, p.type, p.path, p.count]).sort()]);
}

/** Identifies a conflict by both contents: if either side changes, it is a new question. */
function conflictKey(c: Conflict): string {
	return `${c.path}\u0000${hashText(c.localText)}\u0000${hashText(c.remoteText)}`;
}
