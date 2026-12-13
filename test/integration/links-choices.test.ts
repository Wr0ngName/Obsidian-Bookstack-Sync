/**
 * Links never override the user's choices: a link never makes anything sync (shelf not
 * selected, ignored note, outside the sync folder, sync direction), and a choice never
 * breaks working links in BookStack.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BOOKSTACK_URL, changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const admin = makeClient();
let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;
const BOOK = "Shelf/Book A";

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(admin);
	seed = await seedRemote(admin, "Shelf");
});
afterEach(async () => {
	await ctx?.cleanup();
});

const pages = async () => (await admin.listPages()).map((p) => p.name).sort();
const page = async (name: string) => (await admin.listPages()).find((p) => p.name === name)!;
const md = async (name: string) => (await admin.getPageContent((await page(name)).id)).markdown;
const rev = async (id: number) => (await admin.getPage(id)).revision_count;

/** a second shelf in BookStack with one page */
async function otherShelf() {
	const shelf = await admin.createShelf("Other");
	const book = await admin.createBook("Other book");
	await admin.addBookToShelf(shelf.id, book.id);
	const outside = await admin.createPage({ book_id: book.id }, "Outside", "outside text", []);
	return { shelf, book, outside };
}

describe("a link never makes anything sync", () => {
	it("a note of a shelf folder that is not selected: never created in BookStack, the link stays as written", async () => {
		ctx = await makeCtx(["Shelf"]);
		await ctx.sync();
		await ctx.vault.put("Private/Book/Secret.md", "my secret");
		await ctx.vault.put(`${BOOK}/A.md`, "[[Secret]], [[Private/Book/Secret]] and ![[Secret]]\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await pages()).toEqual(["A", "Details", "Intro"]);
		expect((await admin.listShelves()).map((s) => s.name)).toEqual(["Shelf"]);
		expect(await md("A")).toBe("[[Secret]], [[Private/Book/Secret]] and ![[Secret]]");
		expect(await ctx.vault.read("Private/Book/Secret.md")).toBe("my secret");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a BookStack page linking to a shelf that is not selected: nothing of that shelf comes into the vault", async () => {
		const { outside } = await otherShelf();
		await admin.updatePage(seed.p1.id, { markdown: `See [Outside](/link/${outside.id}) and {{@${outside.id}}}` });
		ctx = await makeCtx(["Shelf"]);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await ctx.vault.tree()).filter((p) => !p.startsWith("Shelf"))).toEqual([]);
		expect(await ctx.vault.read(`${BOOK}/Intro.md`)).toContain(`See [Outside](/link/${outside.id}) and {{@${outside.id}}}`);
		const before = await rev(seed.p1.id);
		expect(changes(await ctx.sync())).toBe(0);
		expect(await rev(seed.p1.id)).toBe(before); // BookStack untouched
	});

	it("an ignored note is never created; links to it stay as written", async () => {
		ctx = await makeCtx(["Shelf"]);
		ctx.ignore = ["*.draft.md"];
		await ctx.sync();
		await ctx.vault.put(`${BOOK}/Idea.draft.md`, "not ready");
		await ctx.vault.put(`${BOOK}/A.md`, "See [[Idea.draft]].\n");
		await ctx.sync();
		expect(await pages()).toEqual(["A", "Details", "Intro"]);
		expect(await md("A")).toBe("See [[Idea.draft]].");
	});

	it("pull only: links never write to BookStack; push only: links never write to the vault", async () => {
		const { outside } = await otherShelf();
		ctx = await makeCtx(["Shelf", "Other"]);
		await ctx.sync("pull");
		await ctx.vault.put(`${BOOK}/Intro.md`, "local edit with [[Outside]]\n");
		const before = await rev(seed.p1.id);
		await ctx.sync("pull");
		expect(await rev(seed.p1.id)).toBe(before);

		const p = await makeCtx(["Shelf"]);
		await p.sync("both");
		await admin.updatePage(seed.p2.id, { markdown: `Now links [Outside](/link/${outside.id})` });
		const local = await p.vault.read(`${BOOK}/Chapter 1/Details.md`);
		await p.sync("push");
		expect(await p.vault.read(`${BOOK}/Chapter 1/Details.md`)).toBe(local);
		await p.cleanup();
	});
});

describe("a choice never breaks working links", () => {
	it("deselecting a shelf: links to its pages keep working; the shelf itself is no longer synced", async () => {
		const { outside } = await otherShelf();
		ctx = await makeCtx(["Shelf", "Other"]);
		await ctx.sync();
		await ctx.vault.put(`${BOOK}/A.md`, "See [[Outside]].\n");
		await ctx.sync();
		const a = await page("A");
		expect(await md("A")).toBe(`See [Outside](${BOOKSTACK_URL}/link/${outside.id}).`);

		ctx.targets = ["Shelf"]; // the user stops syncing "Other"
		const aRev = await rev(a.id);
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(changes(r)).toBe(0);
		expect(await rev(a.id)).toBe(aRev); // A's link is not rewritten
		// editing A: the link still points to the (existing) page
		await ctx.vault.put(`${BOOK}/A.md`, "See [[Outside]], edited.\n");
		await ctx.sync();
		expect(await md("A")).toBe(`See [Outside](${BOOKSTACK_URL}/link/${outside.id}), edited.`);
		// editing the deselected note: not synced
		await ctx.vault.put("Other/Other book/Outside.md", "changed locally");
		await ctx.sync();
		expect(await md("Outside")).toBe("outside text");
		// the page is deleted in BookStack: A's link goes back to as written
		await admin.deletePage(outside.id);
		await ctx.sync();
		expect(await md("A")).toBe("See [[Outside]], edited.");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a note moved to a place that is not synced (inside the sync folder): its page leaves BookStack, links to it go back to as written", async () => {
		ctx = await makeCtx(["Shelf"], { root: "BookStack" });
		await ctx.vault.mkdir("BookStack");
		await ctx.sync();
		await ctx.vault.put(`BookStack/${BOOK}/A.md`, "See [[Details]].\n");
		await ctx.sync();
		await ctx.vault.mkdir("BookStack/Parked");
		await ctx.vault.rename(`BookStack/${BOOK}/Chapter 1/Details.md`, "BookStack/Parked/Details.md");
		ctx.hint(`${BOOK}/Chapter 1/Details.md`, "Parked/Details.md");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.deletedRemote).toBe(1); // nothing syncs it there: like a deletion
		expect(await md("A")).toBe("See [[Details]]."); // no page to link to any more: as written
		expect(await ctx.vault.read("BookStack/Parked/Details.md")).toBe("Chapter page body\n"); // the note itself untouched
	});
});
