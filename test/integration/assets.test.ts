import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BOOKSTACK_URL, changes, Ctx, makeClient, makeCtx, waitForBookStack, wipeBookStack } from "../support/harness";

// 1×1 and 2×1 PNGs (BookStack validates images)
const PNG1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==",
	"base64",
);
const PNG2 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=",
	"base64",
);

let ctx: Ctx;

beforeAll(async () => {
	await waitForBookStack();
});
beforeEach(async () => {
	await wipeBookStack(makeClient());
	ctx = await makeCtx(["DIY"]);
});
afterEach(async () => {
	await ctx.cleanup();
});

/** Image URLs point at APP_URL; fetch them through the URL the tests can reach. */
function reachable(url: string): string {
	return url.replace(/^https?:\/\/[^/]+/, BOOKSTACK_URL);
}

async function pageMarkdown(name: string): Promise<{ id: number; markdown: string }> {
	const p = (await ctx.api.listPages()).find((x) => x.name === name)!;
	return { id: p.id, markdown: (await ctx.api.getPageContent(p.id)).markdown };
}

const NOTE = "DIY/NodeMCU/Projects/mmWave Radar.md";
const TEXT = "Wiring:\n\n![[mmwave_radar.png]]\n\nDatasheet: [[radar datasheet.pdf]]\n";

describe("images and attachments", () => {
	beforeEach(async () => {
		await ctx.vault.put("mmwave_radar.png", PNG1); // vault root, outside the synced folders
		await ctx.vault.put("DIY/NodeMCU/_attachments/radar datasheet.pdf", "%PDF-1.4 fake");
		await ctx.vault.put(NOTE, TEXT);
	});

	it("uploads embedded images and linked files, rewrites links remotely, keeps the note intact", async () => {
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings).toEqual([]);
		const { id, markdown } = await pageMarkdown("mmWave Radar");
		const img = /!\[mmwave_radar\.png\]\((http[^)]+\/uploads\/images\/gallery\/[^)]+)\)/.exec(markdown);
		const att = /\[radar datasheet\.pdf\]\((http[^)]+\/attachments\/\d+)\)/.exec(markdown);
		expect(img, markdown).not.toBeNull();
		expect(att, markdown).not.toBeNull();
		const res = await fetch(reachable(img![1]));
		expect(res.status).toBe(200);
		expect(Buffer.from(await res.arrayBuffer()).equals(PNG1)).toBe(true);
		const gallery = await ctx.api.request<{ data: { uploaded_to: number }[] }>("GET", `image-gallery?filter[uploaded_to]=${id}`);
		expect(gallery.data).toHaveLength(1);
		// the attachments folder did not become a chapter, the local note was not rewritten
		expect((await ctx.api.listChapters()).map((c) => c.name)).toEqual(["Projects"]);
		expect(await ctx.vault.read(NOTE)).toBe(TEXT);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("re-uploads a changed image in place (same URL) and deletes unused ones", async () => {
		await ctx.sync();
		const before = (await pageMarkdown("mmWave Radar")).markdown;
		await ctx.vault.put("mmwave_radar.png", PNG2);
		const r = await ctx.sync();
		expect(r.pushed).toBe(1);
		const after = (await pageMarkdown("mmWave Radar")).markdown;
		expect(after).toBe(before);
		const url = /\((http[^)]+gallery[^)]+)\)/.exec(after)![1];
		expect(Buffer.from(await (await fetch(reachable(url))).arrayBuffer()).equals(PNG2)).toBe(true);
		expect(changes(await ctx.sync())).toBe(0);

		await ctx.vault.put(NOTE, "No more pictures.\n");
		await ctx.sync();
		const { id, markdown } = await pageMarkdown("mmWave Radar");
		expect(markdown).toBe("No more pictures.");
		const gallery = await ctx.api.request<{ data: unknown[] }>("GET", `image-gallery?filter[uploaded_to]=${id}`);
		expect(gallery.data).toHaveLength(0);
	});

	it("keeps the BookStack image when the picture is moved in the vault (no re-upload)", async () => {
		await ctx.sync();
		const { id, markdown } = await pageMarkdown("mmWave Radar");
		const before = await ctx.api.request<{ data: { id: number; url: string }[] }>("GET", `image-gallery?filter[uploaded_to]=${id}`);
		expect(before.data).toHaveLength(1);
		// move both files next to the note (note text unchanged: links resolve by name)
		await ctx.vault.put("DIY/NodeMCU/Projects/_attachments/mmwave_radar.png", PNG1);
		await ctx.vault.rm("mmwave_radar.png");
		await ctx.vault.put("DIY/NodeMCU/Projects/_attachments/radar datasheet.pdf", "%PDF-1.4 fake");
		await ctx.vault.rm("DIY/NodeMCU/_attachments");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect((await pageMarkdown("mmWave Radar")).markdown).toBe(markdown); // same URLs
		const after = await ctx.api.request<{ data: { id: number; url: string }[] }>("GET", `image-gallery?filter[uploaded_to]=${id}`);
		expect(after.data.map((i) => i.id)).toEqual(before.data.map((i) => i.id));
		expect(changes(await ctx.sync())).toBe(0);
		expect(await ctx.vault.read(NOTE)).toBe(TEXT);
	});

	it("converts our URLs back to Obsidian embeds when pulling remote edits", async () => {
		await ctx.sync();
		const { id, markdown } = await pageMarkdown("mmWave Radar");
		await ctx.api.updatePage(id, { markdown: markdown.replace("Wiring:", "Wiring (edited in BookStack):") });
		const r = await ctx.sync();
		expect(r.pulled).toBe(1);
		expect(await ctx.vault.read(NOTE)).toBe(TEXT.replace("Wiring:", "Wiring (edited in BookStack):"));
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a file that cannot be uploaded leaves the link as written, without retrying every run", async () => {
		await ctx.vault.put("mmwave_radar.png", "this is not a png"); // BookStack rejects it as an image
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(r.warnings.join("\n")).toMatch(/could not upload mmwave_radar\.png/);
		expect((await pageMarkdown("mmWave Radar")).markdown).toContain("![[mmwave_radar.png]]");
		expect(changes(await ctx.sync())).toBe(0);
		// fixed file → uploaded on the next sync
		await ctx.vault.put("mmwave_radar.png", PNG1);
		await ctx.sync();
		expect((await pageMarkdown("mmWave Radar")).markdown).toMatch(/!\[mmwave_radar\.png\]\(http/);
	});

	it("uploads images of notes that were already linked before (upgrade path)", async () => {
		await ctx.sync();
		const id = (await pageMarkdown("mmWave Radar")).id;
		// simulate an upgraded install: link exists, no asset records, page holds the raw embed
		await ctx.api.updatePage(id, { markdown: TEXT });
		const st = JSON.parse(ctx.saved!);
		for (const e of st.entries) delete e.assets;
		ctx.saved = null;
		const r = await ctx.sync(); // re-pairs by path (raw text equal), then uploads the pending files
		expect(r.errors).toEqual([]);
		expect((await pageMarkdown("mmWave Radar")).markdown).toMatch(/!\[mmwave_radar\.png\]\(http/);
		expect(changes(await ctx.sync())).toBe(0);
	});
});
