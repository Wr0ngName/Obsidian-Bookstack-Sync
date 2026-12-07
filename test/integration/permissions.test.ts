/**
 * Syncing must never change BookStack permissions of existing pages and books.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

interface Perms {
	owner: { id: number };
	role_permissions: { role_id: number; view: boolean; create: boolean; update: boolean; delete: boolean }[];
	fallback_permissions: { inheriting: boolean; view?: boolean | null; create?: boolean | null; update?: boolean | null; delete?: boolean | null };
}

let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;

const EDITOR = 2;
const VIEWER = 3;

async function getPerms(type: "book" | "page" | "chapter", id: number): Promise<Perms> {
	return ctx.api.request<Perms>("GET", `content-permissions/${type}/${id}`);
}
function normalize(p: Perms) {
	return {
		owner: p.owner.id,
		roles: [...p.role_permissions].sort((a, b) => a.role_id - b.role_id),
		fallback: p.fallback_permissions,
	};
}

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	ctx = await makeCtx(["Shelf"]);
	seed = await seedRemote(ctx.api, "Shelf");
	// book: no inheritance, viewers cannot see it, editors can only view
	await ctx.api.request("PUT", `content-permissions/book/${seed.book.id}`, {
		fallback_permissions: { inheriting: false, view: true, create: false, update: false, delete: false },
		role_permissions: [
			{ role_id: VIEWER, view: false, create: false, update: false, delete: false },
			{ role_id: EDITOR, view: true, create: false, update: false, delete: false },
		],
	});
	// page: own permissions, editors may update it
	await ctx.api.request("PUT", `content-permissions/page/${seed.p1.id}`, {
		fallback_permissions: { inheriting: false, view: true, create: false, update: false, delete: false },
		role_permissions: [{ role_id: EDITOR, view: true, create: false, update: true, delete: false }],
	});
	expect((await ctx.sync()).errors).toEqual([]);
});
afterEach(async () => {
	await ctx.cleanup();
});

describe("BookStack permissions while syncing", () => {
	it("are unchanged by content edits, renames, moves and new pages", async () => {
		const bookBefore = normalize(await getPerms("book", seed.book.id));
		const pageBefore = normalize(await getPerms("page", seed.p1.id));
		const p2Before = normalize(await getPerms("page", seed.p2.id));
		expect(bookBefore.fallback.inheriting).toBe(false);
		expect(pageBefore.roles).toHaveLength(1);
		expect(p2Before.fallback.inheriting).toBe(true);

		// local content edit + rename of the restricted page
		await ctx.vault.put("Shelf/Book A/Intro.md", "edited locally\n");
		await ctx.vault.rename("Shelf/Book A/Intro.md", "Shelf/Book A/Intro renamed.md");
		ctx.hint("Shelf/Book A/Intro.md", "Shelf/Book A/Intro renamed.md");
		// rename of the restricted book
		await ctx.vault.rename("Shelf/Book A", "Shelf/Book B");
		ctx.hint("Shelf/Book A", "Shelf/Book B");
		// move of an inheriting page out of its chapter
		await ctx.vault.rename("Shelf/Book B/Chapter 1/Details.md", "Shelf/Book B/Details.md");
		ctx.hint("Shelf/Book B/Chapter 1/Details.md", "Shelf/Book B/Details.md");
		// a brand new page in the restricted book
		await ctx.vault.put("Shelf/Book B/New note.md", "new");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.pushed + r.renamedOrMoved + r.createdRemote).toBeGreaterThanOrEqual(4);

		expect((await ctx.api.getPage(seed.p1.id)).name).toBe("Intro renamed");
		expect(normalize(await getPerms("book", seed.book.id))).toEqual(bookBefore);
		expect(normalize(await getPerms("page", seed.p1.id))).toEqual(pageBefore);
		expect(normalize(await getPerms("page", seed.p2.id))).toEqual(p2Before); // still inheriting
		const created = (await ctx.api.listPages()).find((p) => p.name === "New note")!;
		expect((await getPerms("page", created.id)).fallback_permissions.inheriting).toBe(true); // inherits the book
	});

	it("are unchanged when BookStack-side edits are pulled", async () => {
		const pageBefore = normalize(await getPerms("page", seed.p1.id));
		await ctx.api.updatePage(seed.p1.id, { markdown: "edited in BookStack" });
		const r = await ctx.sync();
		expect(r.pulled).toBe(1);
		expect(normalize(await getPerms("page", seed.p1.id))).toEqual(pageBefore);
	});
});
