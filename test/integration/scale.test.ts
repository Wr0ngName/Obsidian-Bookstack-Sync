import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { BookStackClient } from "../../src/core/bookstack-api";
import { createFetchTransport } from "../support/fetch-transport";
import { BOOKSTACK_URL, changes, Ctx, makeClient, makeCtx, TOKEN_ID, TOKEN_SECRET, waitForBookStack, wipeBookStack } from "../support/harness";

let ctx: Ctx;

beforeAll(async () => {
	await waitForBookStack();
	await wipeBookStack(makeClient());
});
afterEach(async () => {
	await ctx?.cleanup();
});

describe("scale (≈ the size of a real vault)", () => {
	it("pushes ~150 items, then a no-op sync stays cheap", async () => {
		const shelves = ["Writings", "Systems & Infrastructure", "Personal Notes", "Coding & Automation", "DIY & Handcrafting", "Businesses", "Public Writings"];
		ctx = await makeCtx(shelves);
		let files = 0;
		for (const s of shelves) {
			for (let b = 1; b <= 5; b++) {
				for (let p = 1; p <= 2; p++) {
					await ctx.vault.put(`${s}/Book ${b}/Page ${p}.md`, `content ${s} ${b} ${p} #t${b}`);
					files++;
				}
				if (b <= 2) {
					await ctx.vault.put(`${s}/Book ${b}/Chapter/Deep page.md`, `deep ${s} ${b}`);
					files++;
				}
			}
		}
		const t0 = Date.now();
		const r1 = await ctx.sync();
		const pushMs = Date.now() - t0;
		expect(r1.errors).toEqual([]);
		// 7 shelves + 35 books + 14 chapters + pages
		expect(r1.createdRemote).toBe(7 + 35 + 14 + files);

		// count requests of a no-op sync
		let requests = 0;
		const fetchT = createFetchTransport();
		ctx.api = new BookStackClient({
			baseUrl: BOOKSTACK_URL,
			tokenId: TOKEN_ID,
			tokenSecret: TOKEN_SECRET,
			sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
			transport: (req) => {
				requests++;
				return fetchT(req);
			},
		});
		const t1 = Date.now();
		const r2 = await ctx.sync();
		const noopMs = Date.now() - t1;
		expect(changes(r2)).toBe(0);
		// 4 listings + 1 per synced shelf: never per item
		expect(requests).toBe(4 + shelves.length);
		console.log(`scale: ${r1.createdRemote} items pushed in ${pushMs}ms; no-op sync ${requests} requests in ${noopMs}ms`);

		// fresh vault pulling everything back
		const other = await makeCtx(shelves);
		try {
			const r3 = await other.sync();
			expect(r3.errors).toEqual([]);
			expect(r3.createdLocal).toBe(r1.createdRemote);
			expect(await other.vault.read("DIY & Handcrafting/Book 3/Page 2.md")).toBe("content DIY & Handcrafting 3 2 #t3\n");
			expect(changes(await other.sync())).toBe(0);
		} finally {
			await other.cleanup();
		}
	});
});
