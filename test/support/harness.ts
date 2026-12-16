import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import * as nodePath from "path";
import { BookStackClient } from "../../src/core/bookstack-api";
import { Conflict, Direction, PlannedDeletion, Resolution, runSync, SyncReport } from "../../src/core/engine";
import { createFetchTransport } from "./fetch-transport";
import { Layout, RootedVault } from "../../src/core/rooted-vault";
import { loadState, StateStore } from "../../src/core/state";
import { FsVault } from "./fs-vault";

export const BOOKSTACK_URL = process.env.BOOKSTACK_URL ?? "http://localhost:6875";
export const TOKEN_ID = process.env.BS_TOKEN_ID ?? "integrationtesttokenid";
export const TOKEN_SECRET = process.env.BS_TOKEN_SECRET ?? "integrationtesttokensecret";

if (/wr0ng\.name/i.test(BOOKSTACK_URL)) {
	throw new Error("Refusing to run integration tests against a real BookStack instance");
}

export function makeClient(tokenId = TOKEN_ID, tokenSecret = TOKEN_SECRET): BookStackClient {
	return new BookStackClient({
		baseUrl: BOOKSTACK_URL,
		tokenId,
		tokenSecret,
		transport: createFetchTransport(),
		sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
	});
}

/** Client for one of the test users created by docker/bootstrap-roles.php. */
export function roleClient(key: string): BookStackClient {
	return key === "admin" ? makeClient() : makeClient(`${key}tokenid`, `${key}tokensecret`);
}

/**
 * Delete every shelf and book (cascades to chapters/pages), then any chapter or page left
 * without a book (created in a book while it was being deleted, e.g. by an interrupted run):
 * left over, they would show up in every later test.
 */
export async function wipeBookStack(api: BookStackClient): Promise<void> {
	for (const b of await api.listBooks()) await api.deleteBook(b.id);
	for (const s of await api.listShelves()) await api.deleteShelf(s.id);
	for (const c of await api.listChapters()) await api.deleteChapter(c.id);
	for (const p of await api.listPages()) await api.deletePage(p.id);
}

export async function waitForBookStack(timeoutMs = 180000): Promise<void> {
	const api = makeClient();
	const start = Date.now();
	let last: unknown;
	while (Date.now() - start < timeoutMs) {
		try {
			await api.ping();
			return;
		} catch (e) {
			last = e;
			await new Promise((r) => setTimeout(r, 2000));
		}
	}
	throw new Error(`BookStack not reachable at ${BOOKSTACK_URL}: ${String(last)}`);
}

export interface Ctx {
	api: BookStackClient;
	vault: FsVault;
	/** Persisted state JSON (what the plugin would write to disk). */
	saved: string | null;
	targets: string[];
	conflicts: Conflict[];
	resolution: Resolution | ((c: Conflict) => Resolution | Promise<Resolution>);
	deletionPrompts: { plan: PlannedDeletion[]; total: number }[];
	confirm: boolean;
	guard: number;
	ignore: string[];
	maxDownloadBytes?: number;
	/** setting "Keep the BookStack ID in each note" */
	idProperty?: boolean;
	/** Sync folder ("" = vault root). Test code uses real vault paths via `vault`. */
	root: string;
	/** Shelves placed outside the sync folder: shelf → the folder its folder is in (setting "Location"). */
	places: Record<string, string>;
	/** like a manual "Sync now": retry actions BookStack refused before */
	retryRefused: boolean;
	renamedTargets: [string, string][];
	/** Record a vault rename, like the plugin's 'rename' event handler does. */
	hint(from: string, to: string): void;
	sync(direction?: Direction): Promise<SyncReport>;
	state(): StateStore;
	cleanup(): Promise<void>;
}

export async function makeCtx(targets: string[], opts: { root?: string; dir?: string } = {}): Promise<Ctx> {
	const dir = opts.dir ?? (await mkdtemp(nodePath.join(tmpdir(), "bsync-vault-")));
	const pendingHints: { from: string; to: string }[] = [];
	const ctx: Ctx = {
		api: makeClient(),
		vault: new FsVault(dir),
		saved: null,
		targets,
		conflicts: [],
		resolution: "skip",
		deletionPrompts: [],
		confirm: true,
		guard: 50,
		ignore: ["*.excalidraw.md"],
		root: opts.root ?? "",
		places: {},
		retryRefused: false,
		renamedTargets: [],
		hint(from, to) {
			pendingHints.push({ from, to });
		},
		state() {
			return loadState(ctx.saved).state;
		},
		async sync(direction: Direction = "both") {
			// Load from the persisted JSON every run: exercises (de)serialisation like the plugin.
			const state = loadState(ctx.saved).state;
			// carry over hints recorded between runs by tests
			for (const h of pendingHints.splice(0)) state.addHint(h.from, h.to);
			const report = await runSync({
				api: ctx.api,
				vault: new RootedVault(ctx.vault, new Layout(ctx.root, ctx.places)),
				state,
				targets: ctx.targets,
				direction,
				deletionGuard: ctx.guard,
				ignore: ctx.ignore,
				maxDownloadBytes: ctx.maxDownloadBytes,
				idProperty: ctx.idProperty,
				retryRefused: ctx.retryRefused,
				resolveConflict: async (c) => {
					ctx.conflicts.push(c);
					return typeof ctx.resolution === "function" ? await ctx.resolution(c) : ctx.resolution;
				},
				confirmDeletions: async (plan, total) => {
					ctx.deletionPrompts.push({ plan, total });
					return ctx.confirm;
				},
				persist: async () => {
					ctx.saved = JSON.stringify(state.toJSON());
				},
				onTargetRenamed: (from, to) => {
					ctx.renamedTargets.push([from, to]);
					ctx.targets = ctx.targets.map((t) => (t === from ? to : t));
					if (Object.prototype.hasOwnProperty.call(ctx.places, from)) {
						ctx.places[to] = ctx.places[from];
						delete ctx.places[from];
					}
				},
			});
			ctx.saved = JSON.stringify(state.toJSON());
			return report;
		},
		async cleanup() {
			await rm(dir, { recursive: true, force: true });
		},
	};
	return ctx;
}

export function changes(r: SyncReport): number {
	return (
		r.pushed +
		r.pulled +
		r.createdLocal +
		r.createdRemote +
		r.renamedOrMoved +
		r.deletedLocal +
		r.deletedRemote +
		r.linked +
		r.downloaded
	);
}

/** Build a remote tree quickly. */
export async function seedRemote(api: BookStackClient, shelfName: string) {
	const shelf = await api.createShelf(shelfName);
	const book = await api.createBook("Book A");
	await api.setShelfBooks(shelf.id, [book.id]);
	const chapter = await api.createChapter(book.id, "Chapter 1");
	const p1 = await api.createPage({ book_id: book.id }, "Intro", "# Hello\n\nSome **text**.", [
		{ name: "topic", value: "getting started" },
	]);
	const p2 = await api.createPage({ chapter_id: chapter.id }, "Details", "Chapter page body", []);
	return { shelf, book, chapter, p1, p2 };
}
