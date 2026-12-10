import { describe, expect, it } from "vitest";
import { SyncScheduler, Timers } from "../../src/core/scheduler";
import { loadState, migrateV1, StateStore } from "../../src/core/state";
import { DEFAULT_SETTINGS, isInTargets, legacyTokenSecret, normalizeSettings } from "../../src/settings";

describe("StateStore", () => {
	const page = (id: number, path: string) => ({ type: "page" as const, id, path, syncedPath: path, name: String(id) });

	it("indexes by key and path and relocates subtrees", () => {
		const s = new StateStore();
		s.add({ type: "book", id: 1, path: "S/B", syncedPath: "S/B", name: "B" });
		s.add(page(2, "S/B/p.md"));
		s.add(page(3, "S/Bx/q.md"));
		s.relocate("S/B", "S/C");
		expect(s.getByPath("S/C/p.md")?.id).toBe(2);
		expect(s.getByPath("S/B/p.md")).toBeUndefined();
		expect(s.getByPath("S/Bx/q.md")?.id).toBe(3); // prefix match must respect '/'
		expect(s.get("page:2")?.syncedPath).toBe("S/B/p.md"); // baseline untouched
	});

	it("unlinks an entry whose path is taken by another", () => {
		const s = new StateStore();
		s.add(page(1, "a.md"));
		s.add(page(2, "a.md"));
		expect(s.size).toBe(1);
		expect(s.get("page:1")).toBeUndefined();
	});

	it("applies queued rename hints in order", () => {
		const s = new StateStore();
		s.add(page(1, "S/B/a.md"));
		s.addHint("S/B/a.md", "S/B/b.md");
		s.addHint("S/B", "S/C");
		expect(s.applyHints()).toBe(2);
		expect(s.get("page:1")?.path).toBe("S/C/b.md");
		expect(s.hints).toEqual([]);
	});

	it("round-trips through JSON", () => {
		const s = new StateStore();
		s.add({ ...page(1, "S/B/a.md"), rev: "r", hash: "h", mtime: 5, parent: "book:2" });
		s.addHint("x", "y");
		const loaded = loadState(JSON.stringify(s.toJSON()));
		expect(loaded.state.toJSON()).toEqual(s.toJSON());
	});

	it("handles empty, corrupt and unknown files", () => {
		expect(loadState(null).state.size).toBe(0);
		expect(loadState("").corrupt).toBeUndefined();
		expect(loadState("{oops").corrupt).toBe(true);
		expect(loadState('{"foo":1}').corrupt).toBe(true);
	});
});

describe("v1 migration", () => {
	const v1 = {
		local: [
			{ path: "S", lastSynced: "Sun Sep 08 2024 13:53:37 GMT+0200 (heure d’été d’Europe centrale)" },
			{ path: "S/B", lastSynced: "Sun Sep 08 2024 13:53:37 GMT+0200 (Central European Summer Time)" },
			{ path: "S/B/p.md", lastSynced: "garbage" },
			{ path: "S/B/orphan.md" },
		],
		remote: [
			{ type: "bookshelf", id: 1, name: "S" },
			{ type: "book", id: 2, name: "B", shelfId: 1 },
			{ type: "page", id: 3, name: "p", bookId: 2 },
			{ type: "page", id: 4, name: "q", bookId: 2, chapterId: 7 },
		],
		mapping: [
			{ type: "bookshelf", id: 1, path: "S" },
			{ type: "book", id: 2, path: "S/B" },
			{ type: "page", id: 3, path: "S/B/p.md" },
			{ type: "page", id: 3, path: "S/B/dup.md" }, // duplicate key
			{ type: "page", id: 4, path: "S/B/missing-local.md" }, // no local record
			{ type: "page", id: 99, path: "S/B/orphan.md" }, // no remote record
			{ type: "weird", id: 5, path: "x" },
		],
		trashed: [],
	};

	it("keeps only consistent links and parses v1 dates", () => {
		const d = migrateV1(v1);
		expect(d.entries.map((e) => [e.type, e.id, e.path, e.parent])).toEqual([
			["bookshelf", 1, "S", undefined],
			["book", 2, "S/B", "bookshelf:1"],
			["page", 3, "S/B/p.md", "book:2"],
		]);
		expect(d.entries[0].legacySyncedAt).toBe(Date.parse("2024-09-08T11:53:37Z"));
		expect(d.entries[2].legacySyncedAt).toBe(0);
	});

	it("is detected by loadState", () => {
		const r = loadState(JSON.stringify(v1));
		expect(r.migratedFrom).toBe(1);
		expect(r.state.size).toBe(3);
		expect(r.state.dirty).toBe(true);
	});
});

describe("SyncScheduler", () => {
	function fakeTimers() {
		const pending: { fn: () => void; ms: number; id: number }[] = [];
		let id = 0;
		const timers: Timers = {
			setTimeout: (fn, ms) => {
				pending.push({ fn, ms, id: ++id });
				return id;
			},
			clearTimeout: (h) => {
				const i = pending.findIndex((p) => p.id === h);
				if (i >= 0) pending.splice(i, 1);
			},
		};
		return { timers, pending };
	}

	it("never runs concurrently and coalesces requests into one follow-up run", async () => {
		let running = 0;
		let maxRunning = 0;
		let runs = 0;
		let release!: () => void;
		const s = new SyncScheduler(
			async () => {
				running++;
				maxRunning = Math.max(maxRunning, running);
				runs++;
				if (runs === 1) await new Promise<void>((r) => (release = r));
				running--;
			},
			() => undefined,
			{ setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) },
		);
		const first = s.runNow();
		const second = s.runNow();
		const third = s.runNow();
		await Promise.resolve();
		release();
		await Promise.all([first, second, third]);
		expect(runs).toBe(2);
		expect(maxRunning).toBe(1);
		expect(s.busy).toBe(false);
	});

	it("releases the lock when the task throws (the v1 frozen-sync bug)", async () => {
		const errors: unknown[] = [];
		let n = 0;
		const s = new SyncScheduler(
			async () => {
				n++;
				if (n === 1) throw new Error("boom");
			},
			(e) => errors.push(e),
			{ setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms), clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>) },
		);
		await s.runNow();
		expect(s.busy).toBe(false);
		await s.runNow();
		expect(n).toBe(2);
		expect(errors).toHaveLength(1);
	});

	it("debounces requests", async () => {
		const { timers, pending } = fakeTimers();
		let runs = 0;
		const s = new SyncScheduler(async () => void runs++, () => undefined, timers);
		s.request(5000);
		s.request(5000);
		s.request(5000);
		expect(pending).toHaveLength(1);
		pending[0].fn();
		await Promise.resolve();
		await Promise.resolve();
		expect(runs).toBe(1);
	});

	it("stops after dispose", async () => {
		const { timers, pending } = fakeTimers();
		let runs = 0;
		const s = new SyncScheduler(async () => void runs++, () => undefined, timers);
		s.request(1000);
		s.dispose();
		expect(pending).toHaveLength(0);
		await s.runNow();
		expect(runs).toBe(0);
	});
});

describe("settings", () => {
	it("repairs v1 data, including the 'nothing' direction bug", () => {
		const s = normalizeSettings({
			baseUrl: " https://docs.example ",
			apiTokenId: "id",
			apiTokenSecret: "sec",
			syncMode: "live",
			syncDirection: "nothing",
			hasRunBefore: true,
			logLevel: "info",
			syncTargets: ["Writings", "Writings", "/Coding & Automation/", "a/b", 3],
		});
		expect(s.syncDirection).toBe("none");
		expect(s.baseUrl).toBe("https://docs.example");
		expect(s.syncTargets).toEqual(["Writings", "Coding & Automation"]);
		expect(s.conflictPolicy).toBe("ask");
		expect(s.deletionGuard).toBe(DEFAULT_SETTINGS.deletionGuard);
		// the plain-text secret never stays in the settings (it is moved to Obsidian's secret storage)
		expect(s).not.toHaveProperty("apiTokenSecret");
		expect(s.apiTokenSecretName).toBe("");
	});

	it("finds the plain-text token secret earlier versions stored", () => {
		expect(legacyTokenSecret({ apiTokenSecret: " sec " })).toBe("sec");
		expect(legacyTokenSecret({ apiTokenSecretName: "x" })).toBe("");
		expect(legacyTokenSecret(null)).toBe("");
		expect(legacyTokenSecret({ apiTokenSecret: 3 })).toBe("");
	});

	it("clamps numbers and rejects unknown enums", () => {
		const s = normalizeSettings({ pullIntervalSec: 1, debounceSec: "9", deletionGuard: -4, syncMode: "turbo" });
		expect(s.pullIntervalSec).toBe(15);
		expect(s.debounceSec).toBe(9);
		expect(s.deletionGuard).toBe(0);
		expect(s.syncMode).toBe("manual");
		expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
	});

	it("matches paths against targets by top-level folder", () => {
		expect(isInTargets("Writings/Book/a.md", ["Writings"])).toBe(true);
		expect(isInTargets("Writings", ["Writings"])).toBe(true);
		expect(isInTargets("Writings2/a.md", ["Writings"])).toBe(false);
		expect(isInTargets("mmwave_radar.png", ["Writings"])).toBe(false);
	});
});

describe("paths outside the sync folder in the state", () => {
	it("keep their leading '/' in hints, after loading, and when assets move", () => {
		const s = new StateStore();
		s.add({ type: "page", id: 1, path: "Shelf/B/a.md", syncedPath: "Shelf/B/a.md", name: "a" });
		s.addHint("/Shelf/B/a.md", "Shelf/B/b.md");
		expect(s.hints).toEqual([{ from: "/Shelf/B/a.md", to: "Shelf/B/b.md" }]);
		expect(s.applyHints()).toBe(1);
		expect(s.get("page:1")!.path).toBe("Shelf/B/a.md"); // the outside path did NOT match the inside one

		s.addHint("Shelf/B/a.md", "/Elsewhere/a.md");
		s.applyHints();
		expect(s.get("page:1")!.path).toBe("/Elsewhere/a.md");
		const loaded = loadState(JSON.stringify(s.toJSON())).state;
		expect(loaded.get("page:1")!.path).toBe("/Elsewhere/a.md");

		const e = loaded.get("page:1")!;
		e.assets = [{ path: "/img/x.png", kind: "image", id: 3, url: "u", token: "t", hash: "h", missing: true }];
		loaded.relocateAssets("/img", "/archive/img");
		expect(e.assets[0].path).toBe("/archive/img/x.png");
		expect(e.assets[0].missing).toBeUndefined();
		loaded.relocateAssets("/archive/img/x.png", "pics/x.png");
		expect(e.assets[0].path).toBe("pics/x.png");
	});
});
