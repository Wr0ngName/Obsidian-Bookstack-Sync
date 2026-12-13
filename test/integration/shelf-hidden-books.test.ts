/**
 * Moving a book between shelves rewrites each shelf's book list as the token's user sees it.
 * A book on that shelf that this user may not see must stay on it: checked against BookStack.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { makeClient, makeCtx, roleClient, waitForBookStack, wipeBookStack } from "../support/harness";

const admin = makeClient();
const EDITOR_ROLE = 2;

beforeAll(async () => {
	await waitForBookStack();
});

const shelfBooks = async (id: number) => ((await admin.getShelf(id)).books ?? []).map((b) => b.id).sort();

describe("shelves keep the books the user cannot see", () => {
	it("a book moved between shelves by a user who cannot see another book on them: that book stays where it is", async () => {
		await wipeBookStack(admin);
		const moved = await admin.createBook("Moved");
		const hidden = await admin.createBook("Hidden");
		const from = await admin.createShelf("From");
		const to = await admin.createShelf("To");
		await admin.setShelfBooks(from.id, [moved.id, hidden.id]);
		await admin.setShelfBooks(to.id, [hidden.id]);
		await admin.createPage({ book_id: moved.id }, "Page", "text", []);
		// Editors may not even see "Hidden"
		await admin.request("PUT", `content-permissions/book/${hidden.id}`, {
			fallback_permissions: { inheriting: true },
			role_permissions: [{ role_id: EDITOR_ROLE, view: false, create: false, update: false, delete: false }],
		});

		const ctx = await makeCtx(["From", "To"]);
		ctx.api = roleClient("editor");
		try {
			expect((await ctx.sync()).errors).toEqual([]);
			await ctx.vault.rename("From/Moved", "To/Moved");
			ctx.hint("From/Moved", "To/Moved");
			const r = await ctx.sync();
			expect(r.errors).toEqual([]);
			expect(await shelfBooks(to.id)).toEqual([moved.id, hidden.id].sort()); // moved in, Hidden kept
			expect(await shelfBooks(from.id)).toEqual([hidden.id]); // moved out, Hidden kept
		} finally {
			await ctx.cleanup();
		}
	});
});
