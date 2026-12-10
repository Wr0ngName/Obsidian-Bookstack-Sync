/**
 * Links between notes against the real BookStack: what BookStack stores AND renders, both
 * directions, creation in the same sync, targets appearing/disappearing, headings, embeds.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { BOOKSTACK_URL, changes, Ctx, makeClient, makeCtx, roleClient, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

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
	ctx = await makeCtx(["Shelf"]);
	await ctx.sync();
});
afterEach(async () => {
	await ctx.cleanup();
});

const page = async (name: string) => (await admin.listPages()).find((p) => p.name === name)!;
const md = async (name: string) => (await admin.getPageContent((await page(name)).id)).markdown;
/** what BookStack shows: its rendered HTML (includes expanded, links absolute) */
const shown = async (name: string) => (await admin.request<{ html: string }>("GET", `pages/${(await page(name)).id}`)).html;
const rawHtml = async (id: number) => (await admin.request<{ raw_html: string }>("GET", `pages/${id}`)).raw_html;

describe("from Obsidian", () => {
	it("every link form to a synced note becomes a working BookStack link; pulled back unchanged", async () => {
		const text = [
			"Plain [[Details]], aliased [[Details|the details]], path [[Shelf/Book A/Chapter 1/Details]],",
			"markdown [read this](Chapter%201/Details.md), embed:",
			"",
			"![[Details]]",
			"",
			"and `[[Details]]` in code.",
		].join("\n");
		await ctx.vault.put(`${BOOK}/Linker.md`, text + "\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const id = seed.p2.id;
		const base = BOOKSTACK_URL;
		expect(await md("Linker")).toBe(
			[
				`Plain [Details](${base}/link/${id}), aliased [the details](${base}/link/${id}), path [Shelf/Book A/Chapter 1/Details](${base}/link/${id}),`,
				`markdown [read this](${base}/link/${id}), embed:`,
				"",
				`{{@${id}}}`,
				"",
				"and `[[Details]]` in code.",
			].join("\n"),
		);
		// BookStack really shows the included page, and real links
		const html = await shown("Linker");
		expect(html).toContain("Chapter page body");
		expect(html).toContain(`/link/${id}"`);
		// a BookStack edit elsewhere in the page: everything we sent comes back exactly as written
		const linker = await page("Linker");
		await admin.updatePage(linker.id, { markdown: (await md("Linker")) + "\n\nAdded in BookStack." });
		await ctx.sync();
		expect(await ctx.vault.read(`${BOOK}/Linker.md`)).toBe(text + "\n\nAdded in BookStack.\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("headings: the anchor is BookStack's own, also with duplicate headings and this note's own headings", async () => {
		await admin.updatePage(seed.p2.id, { markdown: "Setup steps\n\n## Setup steps\n\nOne\n\n## Setup steps\n\nTwo" });
		await ctx.sync();
		await ctx.vault.put(`${BOOK}/Linker.md`, "# Top\n\n[[Details#Setup steps]] and [[#Top|back up]]\n");
		await ctx.sync();
		const ids = [...(await rawHtml(seed.p2.id)).matchAll(/<h2 id="([^"]+)"/g)].map((m) => m[1]);
		expect(ids).toEqual(["bkmrk-setup-steps-1", "bkmrk-setup-steps-2"]); // the paragraph took the plain id
		const own = (await rawHtml((await page("Linker")).id)).match(/<h1 id="([^"]+)"/)![1];
		expect(await md("Linker")).toBe(
			`# Top\n\n[Details > Setup steps](${BOOKSTACK_URL}/link/${seed.p2.id}#bkmrk-setup-steps-1) and [back up](#${own})`,
		);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("notes linking each other, created in the same sync: linked in that one sync", async () => {
		await ctx.vault.put(`${BOOK}/A.md`, "See [[B]].\n");
		await ctx.vault.put(`${BOOK}/B.md`, "Back to [[A]].\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const a = await page("A");
		const b = await page("B");
		expect(await md("A")).toBe(`See [B](${BOOKSTACK_URL}/link/${b.id}).`);
		expect(await md("B")).toBe(`Back to [A](${BOOKSTACK_URL}/link/${a.id}).`);
		expect(await ctx.vault.read(`${BOOK}/A.md`)).toBe("See [[B]].\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a link to a note that is not synced stays as written, and becomes a real link once it is", async () => {
		await ctx.vault.put(`${BOOK}/A.md`, "See [[Later]] and [[Never]].\n");
		await ctx.sync();
		expect(await md("A")).toBe("See [[Later]] and [[Never]].");
		await ctx.vault.put(`${BOOK}/Later.md`, "I exist now\n");
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		const later = await page("Later");
		expect(await md("A")).toBe(`See [Later](${BOOKSTACK_URL}/link/${later.id}) and [[Never]].`); // A itself unchanged
		expect(await ctx.vault.read(`${BOOK}/A.md`)).toBe("See [[Later]] and [[Never]].\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("when the target is deleted, the link goes back to [[as written]] in BookStack", async () => {
		await ctx.vault.put(`${BOOK}/A.md`, "See [[Details]].\n");
		await ctx.sync();
		await ctx.vault.rm(`${BOOK}/Chapter 1/Details.md`);
		const r = await ctx.sync();
		expect(r.deletedRemote).toBe(1);
		expect(await md("A")).toBe("See [[Details]].");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a link to a note outside the sync folder stays as written; a link to itself works", async () => {
		await wipeBookStack(admin);
		seed = await seedRemote(admin, "Shelf");
		const rooted = await makeCtx(["Shelf"], { root: "BookStack" });
		await rooted.vault.mkdir("BookStack");
		await rooted.sync();
		await rooted.vault.put("Private/Diary.md", "dear diary"); // outside the sync folder
		await rooted.vault.put("BookStack/Shelf/Book A/A.md", "Not [[Diary]], but [[A|myself]].\n");
		const r = await rooted.sync();
		expect(r.errors).toEqual([]);
		const a = await page("A");
		expect(await md("A")).toBe(`Not [[Diary]], but [myself](${BOOKSTACK_URL}/link/${a.id}).`);
		expect(changes(await rooted.sync())).toBe(0);
		await rooted.cleanup();
	});

	it("a note whose name has a dot is a link target, never uploaded as an attachment", async () => {
		await ctx.vault.put(`${BOOK}/Release v1.2.md`, "Notes\n");
		await ctx.vault.put(`${BOOK}/A.md`, "See [[Release v1.2]].\n");
		await ctx.sync();
		const rel = await page("Release v1.2");
		const a = await page("A");
		expect(await md("A")).toBe(`See [Release v1.2](${BOOKSTACK_URL}/link/${rel.id}).`);
		const att = await admin.request<{ data: unknown[] }>("GET", `attachments?filter[uploaded_to]=${a.id}`);
		expect(att.data).toEqual([]);
	});
});

describe("from BookStack", () => {
	it("links and includes written in BookStack's editor become [[links]] and embeds", async () => {
		// BookStack's own address (APP_URL), which its editor uses; may differ from the configured URL
		const appUrl = (await admin.systemBaseUrl()) ?? BOOKSTACK_URL;
		const url = `${appUrl}/books/book-a/page/details`;
		await admin.updatePage(seed.p1.id, {
			markdown: `Read [the details](${url}), [Details](/link/${seed.p2.id}) and\n\n{{@${seed.p2.id}}}\n\n[elsewhere](https://example.org/link/${seed.p2.id})`,
		});
		await ctx.sync();
		const body = (await ctx.vault.read(`${BOOK}/Intro.md`)).replace(/^---[\s\S]*?---\n/, "");
		expect(body).toBe("Read [[Details|the details]], [[Details]] and\n\n![[Details]]\n\n[elsewhere](https://example.org/link/" + seed.p2.id + ")\n");
		// edited in Obsidian: what BookStack had goes back exactly
		await ctx.vault.put(`${BOOK}/Intro.md`, (await ctx.vault.read(`${BOOK}/Intro.md`)).replace("Read", "Please read"));
		await ctx.sync();
		expect(await md("Intro")).toBe(
			`Please read [the details](${url}), [Details](/link/${seed.p2.id}) and\n\n{{@${seed.p2.id}}}\n\n[elsewhere](https://example.org/link/${seed.p2.id})`,
		);
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a link to a page that is not synced yet becomes a [[link]] once that page is pulled", async () => {
		const other = await admin.createShelf("Other");
		const ob = await admin.createBook("Other book");
		await admin.addBookToShelf(other.id, ob.id);
		const op = await admin.createPage({ book_id: ob.id }, "Outside", "x", []);
		await admin.updatePage(seed.p1.id, { markdown: `See [Outside](/link/${op.id})` });
		await ctx.sync();
		expect(await ctx.vault.read(`${BOOK}/Intro.md`)).toContain(`[Outside](/link/${op.id})`);
		ctx.targets.push("Other"); // the user now syncs that shelf too
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		expect(await ctx.vault.read(`${BOOK}/Intro.md`)).toContain("See [[Outside]]");
		expect(await md("Intro")).toBe(`See [Outside](/link/${op.id})`); // BookStack untouched
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a read-only user (pull) gets the [[links]] too; a page it cannot see stays a URL", async () => {
		const hidden = await admin.createPage({ book_id: seed.book.id }, "Hidden", "secret", []);
		await admin.request("PUT", `content-permissions/page/${hidden.id}`, {
			fallback_permissions: { inheriting: false, view: false, create: false, update: false, delete: false },
			role_permissions: [],
		});
		await admin.updatePage(seed.p1.id, { markdown: `[d](/link/${seed.p2.id}) [h](/link/${hidden.id})` });
		const v = await makeCtx(["Shelf"]);
		v.api = roleClient("viewer");
		const r = await v.sync("pull");
		expect(r.errors).toEqual([]);
		expect(await v.vault.read(`${BOOK}/Intro.md`)).toContain(`[[Details|d]] [h](/link/${hidden.id})`);
		await v.cleanup();
	});
});
