/**
 * Several devices (risk register D3, M1): the same shelves synced from two vaults, as when
 * Obsidian Sync (or any file sync) copies the notes — and maybe the plugin's sync data — to
 * another device.
 */
import { cp } from "fs/promises";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

let a: Ctx;
let b: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	a = await makeCtx(["Shelf"]);
	seed = await seedRemote(a.api, "Shelf");
});
afterEach(async () => {
	await a?.cleanup();
	await b?.cleanup();
	b = undefined as unknown as Ctx;
});

/** What Obsidian Sync (or any file sync) does: the note's file copied from one vault to the other. */
async function copyNote(from: Ctx, to: Ctx, path: string): Promise<void> {
	await to.vault.put(path, await from.vault.read(path));
}

describe("two devices, each with its own sync data, the notes copied between them by Obsidian Sync", () => {
	beforeEach(async () => {
		await a.sync();
		b = await makeCtx(["Shelf"]);
		await b.sync(); // B pulls the shelves too
	});

	it("a note created on A reaches B through Obsidian Sync and through BookStack: one page, nothing asked", async () => {
		await a.vault.put("Shelf/Book A/From A.md", "Written on A\n");
		await a.sync();
		await copyNote(a, b, "Shelf/Book A/From A.md");
		const r = await b.sync();
		expect(r.errors).toEqual([]);
		expect(b.conflicts).toEqual([]);
		expect((await a.api.listPages()).filter((p) => p.name === "From A")).toHaveLength(1);
		expect(changes(await b.sync())).toBe(0);
	});

	it("a note created on A and copied to B before anyone synced: one page", async () => {
		await a.vault.put("Shelf/Book A/Early.md", "Early note\n");
		await copyNote(a, b, "Shelf/Book A/Early.md");
		await b.sync(); // B is first to sync it
		await a.sync();
		expect(a.conflicts).toEqual([]);
		expect((await a.api.listPages()).filter((p) => p.name === "Early")).toHaveLength(1);
		expect(changes(await a.sync()) + changes(await b.sync())).toBe(0);
	});

	it("an edit made on A arrives on B both ways (file and BookStack): no conflict, nothing sent again", async () => {
		await a.vault.put("Shelf/Book A/Intro.md", (await a.vault.read("Shelf/Book A/Intro.md")).replace("Some **text**.", "Edited on A."));
		await a.sync();
		await copyNote(a, b, "Shelf/Book A/Intro.md");
		const r = await b.sync();
		expect(b.conflicts).toEqual([]);
		expect(r.pushed).toBe(0);
		expect(changes(await b.sync())).toBe(0);
	});

	it("different notes edited on A and on B: both edits reach BookStack and both devices", async () => {
		await a.vault.put("Shelf/Book A/Intro.md", (await a.vault.read("Shelf/Book A/Intro.md")).replace("Some **text**.", "Edited on A."));
		await b.vault.put("Shelf/Book A/Chapter 1/Details.md", "Edited on B.\n");
		await a.sync();
		await b.sync();
		await copyNote(a, b, "Shelf/Book A/Intro.md");
		await copyNote(b, a, "Shelf/Book A/Chapter 1/Details.md");
		await a.sync();
		await b.sync();
		expect(a.conflicts.concat(b.conflicts)).toEqual([]);
		expect((await a.api.getPageContent(seed.p1.id)).markdown).toContain("Edited on A.");
		expect((await a.api.getPageContent(seed.p2.id)).markdown).toBe("Edited on B.");
		expect(await a.vault.read("Shelf/Book A/Chapter 1/Details.md")).toBe("Edited on B.\n");
		expect(await b.vault.read("Shelf/Book A/Intro.md")).toContain("Edited on A.");
	});

	it("the same note edited differently on A and on B: the second device to sync is asked, nothing overwritten", async () => {
		await a.vault.put("Shelf/Book A/Chapter 1/Details.md", "Version A\n");
		await b.vault.put("Shelf/Book A/Chapter 1/Details.md", "Version B\n");
		await a.sync();
		await b.sync();
		expect(b.conflicts.map((c) => c.path)).toEqual(["Shelf/Book A/Chapter 1/Details.md"]);
		expect((await a.api.getPageContent(seed.p2.id)).markdown).toBe("Version A");
		expect(await b.vault.read("Shelf/Book A/Chapter 1/Details.md")).toBe("Version B\n");
	});
});

describe("a colleague saving the page while the sync sends the note (risk C3)", () => {
	it("nothing is sent over the colleague's version: the next sync asks", async () => {
		await a.sync();
		await a.vault.put("Shelf/Book A/Intro.md", "Mine\n");
		// the colleague saves just after this sync looked at BookStack, before it sends
		const getPage = a.api.getPage.bind(a.api);
		let done = false;
		a.api.getPage = async (id: number) => {
			if (id === seed.p1.id && !done) {
				done = true;
				await makeClient().updatePage(id, { markdown: "The colleague's version" });
			}
			return getPage(id);
		};
		const r = await a.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/changed in BookStack while syncing — nothing sent/);
		expect((await a.api.getPageContent(seed.p1.id)).markdown).toBe("The colleague's version");
		expect(await a.vault.read("Shelf/Book A/Intro.md")).toBe("Mine\n");
		a.api.getPage = getPage;
		await a.sync();
		expect(a.conflicts.map((c) => c.path)).toEqual(["Shelf/Book A/Intro.md"]);
		expect((await a.api.getPageContent(seed.p1.id)).markdown).toBe("The colleague's version"); // still not overwritten (skip)
	});
});

// risk D3 (docs/RISKS.md): a second device getting the sync data before (some of) the notes deleted
// their pages in BookStack. Now each device keeps its own sync data; data from elsewhere (shared by
// an earlier version) is adopted marked as such, and a note missing then is never taken for deleted.
describe("a second device (risk D3)", () => {
	async function deviceWithSomeNotes(fromAnotherDevice: boolean): Promise<number> {
		for (let i = 0; i < 5; i++) await a.api.createPage({ book_id: seed.book.id }, `Note ${i}`, `Text ${i}`, []);
		await a.sync();
		const before = (await a.api.listPages()).length;
		b = await makeCtx(["Shelf"]);
		if (fromAnotherDevice) {
			// what the plugin does with sync data it did not make here (loadStateFile)
			b.saved = JSON.stringify({ ...(JSON.parse(a.saved!) as object), fromAnotherDevice: true });
		}
		// Obsidian Sync is still copying: only some notes are here yet
		for (const f of ["Shelf/Book A/Intro.md", "Shelf/Book A/Note 0.md", "Shelf/Book A/Note 1.md"]) await copyNote(a, b, f);
		return before;
	}

	it("with sync data made on another device: no page deleted, the missing notes downloaded, said once", async () => {
		const before = await deviceWithSomeNotes(true);
		const r = await b.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(0);
		expect(b.deletionPrompts).toEqual([]);
		expect((await a.api.listPages()).length).toBe(before);
		expect(await b.vault.read("Shelf/Book A/Note 4.md")).toBe("Text 4\n"); // downloaded: the same note
		expect(r.warnings.join("\n")).toMatch(/downloaded again, not deleted: the sync data came from another device/);
		// the late notes arrive (same text): nothing happens
		for (const f of ["Shelf/Book A/Note 2.md", "Shelf/Book A/Note 3.md"]) await copyNote(a, b, f);
		expect(changes(await b.sync())).toBe(0);
		// from now on the sync data is this device's: a note deleted here is deleted in BookStack
		await b.vault.rm("Shelf/Book A/Note 4.md");
		expect((await b.sync()).deletedRemote).toBe(1);
	});

	it("with no sync data of its own (a new device): nothing deleted, the notes paired, the rest downloaded", async () => {
		const before = await deviceWithSomeNotes(false);
		const r = await b.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(0);
		expect((await a.api.listPages()).length).toBe(before);
		expect(b.conflicts).toEqual([]);
		expect(changes(await b.sync())).toBe(0);
	});

	it("a real deletion made on the device whose own sync data it is: deleted as always", async () => {
		await a.sync();
		await a.vault.rm("Shelf/Book A/Intro.md");
		expect((await a.sync()).deletedRemote).toBe(1);
	});
});
