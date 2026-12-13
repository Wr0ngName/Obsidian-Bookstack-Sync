/**
 * Run by scripts/upgrade-check.sh INSIDE the previous release (its own engine and harness):
 * builds a realistic vault synced by that release, and saves it with its sync data for this
 * version's upgrade test (test/integration/upgrade.test.ts). Not part of the normal suites.
 */
import { cp, mkdir, writeFile } from "fs/promises";
import { it, expect } from "vitest";
import { changes, makeClient, makeCtx, waitForBookStack, wipeBookStack } from "../support/harness";

const OUT = process.env.UPGRADE_FIXTURE ?? "/fixture";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");

it("produces the upgrade fixture", async () => {
	await waitForBookStack();
	const admin = makeClient();
	await wipeBookStack(admin);
	// BookStack side, as written by people in BookStack
	const book = await admin.createBook("Electronics & DIY (2024) ü");
	const shelf = await admin.createShelf("Docs");
	await admin.setShelfBooks(shelf.id, [book.id]);
	const chapter = await admin.createChapter(book.id, "Chapter #1 – Basics");
	const intro = await admin.createPage({ book_id: book.id }, "Intro", "# Hello\n\n## Setup steps\n\nSome **text**.", [
		{ name: "topic", value: "getting started" },
		{ name: "Status", value: "In Progress" },
	]);
	const cafe = await admin.createPage({ chapter_id: chapter.id }, "Café #1 & (draft) [v2] ünï 🚀", "placeholder", [{ name: "lang", value: "fr" }]);
	const img = await admin.uploadImage(cafe.id, "wiring diagram (v2).png", new Uint8Array(PNG));
	const att = await admin.uploadAttachment(cafe.id, "datasheet ü.pdf", new TextEncoder().encode("%PDF-1.4 fake"));
	const introPage = await admin.getPage(intro.id);
	await admin.updatePage(cafe.id, {
		markdown: [
			`See [Intro](${admin.baseUrl}/link/${intro.id}) and [the steps](${admin.baseUrl}/link/${intro.id}#bkmrk-setup-steps).`,
			`Also [by address](${admin.baseUrl}/books/${introPage.book_slug ?? "x"}/page/${introPage.slug}).`,
			"",
			`![Wiring](${img.url})`,
			"",
			`[The datasheet](${att.url})`,
			"",
			"```js",
			`const link = "[Intro](${admin.baseUrl}/link/${intro.id})"; // #notatag`,
			"```",
		].join("\n"),
	});
	await admin.createPage({ book_id: book.id }, "Q: Why?", "An answer with a #hashtag and `#code`.", []);

	const root = "BookStack ＃ & (ü)";
	const ctx = await makeCtx(["Docs"], { root });
	// Obsidian's "In subfolder under current folder": downloads land in paths with "&", "＃", "(", accents
	const attachmentFolder = "./_files & (ü)";
	ctx.vault.attachmentFolder = attachmentFolder;
	await ctx.vault.mkdir(root);
	expect((await ctx.sync()).errors).toEqual([]);
	// Obsidian side, as written by people in Obsidian
	const bookDir = `${root}/Docs/Electronics & DIY (2024) ü`;
	await ctx.vault.put(`${bookDir}/photo ü (1).png`, PNG);
	await ctx.vault.put(
		`${bookDir}/Written in Obsidian ü.md`,
		[
			"---",
			"tags:",
			"  - project/alpha",
			"aliases: [Obsidian note]",
			"---",
			"Links: [[Intro]], [[Intro#Setup steps|the steps]], [[#Local heading]], [[Not synced yet]].",
			"",
			"![[photo ü (1).png]]",
			"",
			"Inline #inline-tag and **#bold** tags, `#code` is not one.",
			"",
			"| Table | ![[photo ü (1).png\\|100]] |",
			"| --- | --- |",
			"",
			"## Local heading",
			"",
			"```",
			"[[Intro]] in code",
			"```",
		].join("\n") + "\n",
	);
	await ctx.vault.put(`${bookDir}/Chapter ＃1 – Basics/Nested note.md`, "Nested, see [[Café ＃1 & (draft) [v2] ünï 🚀]].\n");
	for (let i = 0; i < 4; i++) {
		const r = await ctx.sync();
		expect(r.errors).toEqual([]);
		if (i >= 2) expect(changes(r)).toBe(0); // settled
	}
	await mkdir(OUT, { recursive: true });
	await cp(ctx.vault.root, `${OUT}/vault`, { recursive: true });
	await writeFile(`${OUT}/state.json`, ctx.saved!);
	await writeFile(`${OUT}/meta.json`, JSON.stringify({ root, targets: ["Docs"], attachmentFolder }));
	await ctx.cleanup();
});
