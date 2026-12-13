/**
 * Upgrading changes nothing: a vault and its sync data produced by the previous release (built
 * by its own engine in a worktree of its tag, see scripts/upgrade-check.sh), synced by this
 * version: no note rewritten, no file renamed, downloaded or uploaded, no page re-sent or
 * renamed in BookStack, nothing asked. Skipped when no fixture is given (UPGRADE_FIXTURE).
 */
import { createHash } from "crypto";
import { cp, mkdtemp, readFile } from "fs/promises";
import { tmpdir } from "os";
import * as nodePath from "path";
import { describe, expect, it, vi } from "vitest";
import { changes, makeClient, makeCtx, waitForBookStack } from "../support/harness";

const FIX = process.env.UPGRADE_FIXTURE;

describe.skipIf(!FIX)("upgrade from the previous release", () => {
	it("the first and second syncs change nothing, anywhere", async () => {
		await waitForBookStack();
		const admin = makeClient();
		const meta = JSON.parse(await readFile(`${FIX}/meta.json`, "utf8")) as { root: string; targets: string[]; attachmentFolder?: string };
		const dir = await mkdtemp(nodePath.join(tmpdir(), "bsync-upgrade-"));
		await cp(`${FIX}/vault`, dir, { recursive: true });
		const ctx = await makeCtx(meta.targets, { root: meta.root, dir });
		ctx.saved = await readFile(`${FIX}/state.json`, "utf8");
		if (meta.attachmentFolder) ctx.vault.attachmentFolder = meta.attachmentFolder; // the user's setting

		const vaultNow = async () => {
			const out: Record<string, string> = {};
			for (const f of await ctx.vault.tree()) {
				if (f.endsWith("/")) continue;
				out[f] = createHash("sha1").update(await ctx.vault.readBinary(f)).digest("hex");
			}
			return out;
		};
		const bookstackNow = async () =>
			JSON.stringify({
				pages: (await admin.listPages()).map((p) => [p.id, p.name, p.updated_at]),
				books: (await admin.listBooks()).map((b) => [b.id, b.name, b.updated_at]),
				chapters: (await admin.listChapters()).map((c) => [c.id, c.name, c.updated_at]),
				images: (await admin.request<{ data: { id: number; updated_at: string }[] }>("GET", "image-gallery?count=500")).data.map((i) => [i.id, i.updated_at]),
			});
		const vaultBefore = await vaultNow();
		const bookstackBefore = await bookstackNow();
		const writes = ["createPage", "updatePage", "deletePage", "uploadImage", "replaceImage", "deleteImage", "uploadAttachment", "replaceAttachment", "deleteAttachment", "renameBook", "updateChapter", "createBook", "createChapter", "createShelf"] as const;
		const spies = writes.map((m) => vi.spyOn(ctx.api, m));

		for (let i = 0; i < 2; i++) {
			const r = await ctx.sync();
			expect(r.errors).toEqual([]);
			expect(r.warnings).toEqual([]);
			expect(changes(r)).toBe(0);
			expect([r.repairedLinks, r.renamedForLinks, r.idsWritten]).toEqual([0, 0, 0]);
		}
		expect(ctx.conflicts).toEqual([]);
		for (const s of spies) expect(s, s.getMockName()).not.toHaveBeenCalled();
		expect(await vaultNow()).toEqual(vaultBefore);
		expect(await bookstackNow()).toBe(bookstackBefore);
		await ctx.cleanup();
	});
});
