/**
 * The fixes of the 1.1.1 code review, in a real Obsidian (desktop, then phone): what the user
 * does through Obsidian itself, what they see (dialogs, notices), and what BookStack really has.
 * Each case also checks that a second sync changes nothing.
 */
import { browser, expect } from "@wdio/globals";
import {
	BOOKSTACK_LINK,
	createPage,
	galleryOf,
	getPage,
	imageData,
	listPages,
	pageByName,
	PNG,
	PNG2,
	seed,
	updatePage,
	uploadImage,
	wipe,
} from "../support/bookstack";
import {
	backgroundSync,
	clickModalButton,
	create,
	exists,
	finishSync,
	isMobile,
	modalText,
	modify,
	notices,
	read,
	rename,
	setSetting,
	startSyncNow,
	statusBar,
	syncNow,
	trash,
	until,
} from "../support/obsidian";

type AnyApp = any;
let ids: Awaited<ReturnType<typeof seed>>;
const INTRO = "Shelf/Book A/Intro.md";

/** What the last sync did (the plugin's own report). */
const report = () =>
	browser.executeObsidian(({ app }) => {
		const r = (app as AnyApp).plugins.plugins["bookstack-sync"].lastReport;
		return r as { pushed: number; pulled: number; createdLocal: number; createdRemote: number; conflicts: number; warnings: string[]; errors: { path: string; message: string }[] };
	});
const changed = async () => {
	const r = await report();
	return r.pushed + r.pulled + r.createdLocal + r.createdRemote;
};

/** Write a file's bytes through Obsidian (as an image editor saving it would). */
const writeBinary = (path: string, bytes: Buffer) =>
	browser.executeObsidian(
		async ({ app }, p, b) => {
			const data = new Uint8Array(b).buffer;
			const f = app.vault.getFileByPath(p);
			if (f) await app.vault.modifyBinary(f, data);
			else await app.vault.createBinary(p, data);
		},
		path,
		Array.from(bytes),
	);

/** The file an embed of a note resolves to, by Obsidian's own link resolution. */
const embedTarget = (notePath: string) =>
	browser.executeObsidian(({ app }, p) => {
		const embed = app.metadataCache.getCache(p)?.embeds?.[0];
		return embed ? (app.metadataCache.getFirstLinkpathDest(embed.link.split("|")[0], p)?.path ?? null) : null;
	}, notePath);

/** Answer the open dialog and wait until it is gone (on phones it slides out: never read it twice). */
async function answer(button: string): Promise<void> {
	await clickModalButton(button);
	await until(async () => (await modalText()) === "", "the dialog closes");
}

/** The status bar's explanation (its tooltip), where desktop says why it does not sync. */
const statusDetail = () =>
	browser.executeObsidian(() => [...document.querySelectorAll(".status-bar-item")].map((n) => n.getAttribute("aria-label") ?? "").join(" | "));

const clearNotices = () => browser.executeObsidian(() => document.querySelectorAll(".notice").forEach((n) => n.remove()));

describe("code review fixes (real Obsidian)", () => {
	before(async () => {
		await wipe();
		ids = await seed();
		await syncNow();
	});

	describe("conflicts: an answer applies only to what was shown, a skip is left alone", () => {
		it("'Keep Obsidian version' after BookStack changed while the dialog was open: nothing applied, asked again with the new text", async () => {
			await modify(INTRO, "Mine, from Obsidian\n");
			await updatePage(ids.intro.id, { markdown: "Theirs, from BookStack" });
			await startSyncNow();
			await until(async () => (await modalText()).includes("Sync conflict"), "the conflict dialog");
			// a colleague saves again in BookStack while the dialog is open
			await updatePage(ids.intro.id, { markdown: "Theirs, edited again while you were choosing" });
			await answer("Keep Obsidian version");
			await finishSync();
			expect((await getPage(ids.intro.id)).markdown).toBe("Theirs, edited again while you were choosing");
			expect((await report()).warnings.join("\n")).toMatch(/changed in BookStack while you were choosing — nothing applied, asked again/);
			expect(await read(INTRO)).toContain("Mine, from Obsidian"); // the note is untouched too

			// asked again, with what BookStack has now; this answer is applied
			await startSyncNow();
			await until(async () => (await modalText()).includes("Sync conflict"), "the conflict dialog, again");
			expect(await modalText()).toContain("Theirs, edited again while you were choosing");
			await answer("Keep Obsidian version");
			await finishSync();
			expect((await getPage(ids.intro.id)).markdown).toContain("Mine, from Obsidian");
			await syncNow();
			expect(await changed()).toBe(0);
		});

		it("'Skip' leaves the BookStack edit alone, even when a note it links to is created in the same sync", async () => {
			await modify(INTRO, "Intro text, see [[Brand new]]\n");
			await syncNow();
			await modify(INTRO, "Edited in Obsidian, see [[Brand new]]\n");
			await updatePage(ids.intro.id, { markdown: "Edited in BookStack" });
			await create("Shelf/Book A/Brand new.md", "A new note\n");
			await startSyncNow();
			await until(async () => (await modalText()).includes("Sync conflict"), "the conflict dialog");
			await answer("Skip");
			await finishSync();
			expect((await getPage(ids.intro.id)).markdown).toBe("Edited in BookStack"); // not pushed over by the link pass
			expect(await read(INTRO)).toContain("Edited in Obsidian, see [[Brand new]]");
			expect(await pageByName("Brand new")).toBeDefined();

			// decided later: BookStack's version
			await startSyncNow();
			await until(async () => (await modalText()).includes("Sync conflict"), "the conflict dialog, again");
			await answer("Keep BookStack version");
			await finishSync();
			expect(await read(INTRO)).toContain("Edited in BookStack");
			expect((await getPage(ids.intro.id)).markdown).toBe("Edited in BookStack");
		});
	});

	describe("files and text changed on different sides", () => {
		it("an image edited in Obsidian while the text was edited in BookStack: no conflict, both kept", async () => {
			const page = await createPage({ book_id: ids.book.id }, "Radar", "placeholder");
			const img = await uploadImage(page.id, "radar.png", PNG);
			await updatePage(page.id, { markdown: `Radar intro\n\n![Radar](${img.url})` });
			await syncNow();
			const note = "Shelf/Book A/Radar.md";
			await until(async () => (await embedTarget(note)) !== null, "Obsidian resolves the downloaded image");
			const file = (await embedTarget(note))!;

			await writeBinary(file, PNG2); // the user edits the picture in Obsidian
			await updatePage(page.id, { markdown: `Radar intro, edited in BookStack\n\n![Radar](${img.url})` });
			await backgroundSync();
			await browser.pause(500);
			expect(await modalText()).toBe(""); // no conflict dialog
			const md = (await getPage(page.id)).markdown;
			expect(md).toContain("Radar intro, edited in BookStack"); // never pushed over
			expect(md).toContain(`(${img.url})`); // the same BookStack image…
			expect((await imageData(img.id)).equals(PNG2)).toBe(true); // …now with the edited picture
			expect(await read(note)).toContain("Radar intro, edited in BookStack");
			expect(await embedTarget(note)).toBe(file);
			await backgroundSync();
			expect(await changed()).toBe(0);
		});

		it("an image sized in a table (![[pic.png\\|300]]) is uploaded and shown in BookStack", async () => {
			await writeBinary("Shelf/Book A/pic.png", PNG);
			const text = "| Picture | Note |\n| --- | --- |\n| ![[pic.png\\|300]] | the board |\n";
			await create("Shelf/Book A/Table.md", text);
			await until(async () => (await embedTarget("Shelf/Book A/Table.md")) === "Shelf/Book A/pic.png", "Obsidian resolves the embed");
			await syncNow();
			const page = (await pageByName("Table"))!;
			const gallery = await galleryOf(page.id);
			expect(gallery).toHaveLength(1);
			expect(page.markdown).toContain(`(${gallery[0].url})`);
			expect(page.markdown).not.toContain("![[");
			expect(await read("Shelf/Book A/Table.md")).toBe(text); // the note stays as written
			await syncNow();
			expect(await changed()).toBe(0);
		});
	});

	describe("text read and written exactly", () => {
		it("a BookStack page starting with ---…--- stays text: no properties appear, edits keep it", async () => {
			const md = "---\ntitle: not a property\n---\nThe rest of the page.";
			const page = await createPage({ book_id: ids.book.id }, "Front matter look-alike", md);
			await syncNow();
			const note = "Shelf/Book A/Front matter look-alike.md";
			expect(await read(note)).toBe(`---\n---\n${md}\n`);
			await until(async () => (await browser.executeObsidian(({ app }, p) => !!app.metadataCache.getCache(p), note)) === true, "indexed");
			const props = await browser.executeObsidian(({ app }, p) => app.metadataCache.getCache(p)?.frontmatter ?? {}, note);
			expect(props).not.toHaveProperty("title"); // Obsidian shows no property from the page's text
			await syncNow();
			expect(await changed()).toBe(0);

			await modify(note, (await read(note)).replace("The rest", "Edited: the rest"));
			await syncNow();
			expect((await getPage(page.id)).markdown).toBe(md.replace("The rest", "Edited: the rest"));
		});

		it("code is never converted, either way; links outside code are", async () => {
			const link = `[Intro](${BOOKSTACK_LINK}/link/${ids.intro.id})`;
			const md = `See ${link}.\n\n\`\`\`md\n${link}\n\`\`\`\n\nInline \`${link}\` stays.`;
			const page = await createPage({ book_id: ids.book.id }, "Code sample", md);
			await syncNow();
			const note = "Shelf/Book A/Code sample.md";
			const text = await read(note);
			expect(text).toBe(`See [[Intro]].\n\n\`\`\`md\n${link}\n\`\`\`\n\nInline \`${link}\` stays.\n`);
			await until(
				async () =>
					(await browser.executeObsidian(({ app }, p) => Object.keys(app.metadataCache.resolvedLinks[p] ?? {}), note)).includes(INTRO),
				"Obsidian resolves the converted link",
			);
			// an edit goes back with the code exactly as it was, the link as BookStack had it
			await modify(note, text + "\nAppended in Obsidian.\n");
			await syncNow();
			expect((await getPage(page.id)).markdown).toBe(`${md}\n\nAppended in Obsidian.`);
			await syncNow();
			expect(await changed()).toBe(0);
		});

		it("a page named like a Windows device (CON) gets a note Windows can hold; BookStack keeps the name", async () => {
			const page = await createPage({ book_id: ids.book.id }, "CON", "Device-named page");
			await syncNow();
			expect(await exists("Shelf/Book A/CON_.md")).toBe(true);
			expect(await exists("Shelf/Book A/CON.md")).toBe(false);
			await syncNow();
			expect(await changed()).toBe(0);
			expect((await getPage(page.id)).name).toBe("CON");
			await modify("Shelf/Book A/CON_.md", "Device-named page, edited\n");
			await syncNow();
			expect((await getPage(page.id)).markdown).toBe("Device-named page, edited");
			expect((await getPage(page.id)).name).toBe("CON");
		});
	});

	describe("what Obsidian itself does, and the sync rules", () => {
		it("a page renamed in BookStack while the page linking to it was edited there: Obsidian's own link update is no conflict", async () => {
			// "Automatically update internal links" on (as most users have it)
			await browser.executeObsidian(({ app }) => (app.vault as AnyApp).setConfig("alwaysUpdateLinks", true));
			const target = await createPage({ book_id: ids.book.id }, "Link target", "Target body");
			const linker = await createPage({ book_id: ids.book.id }, "Zed linker", `See [Link target](${BOOKSTACK_LINK}/link/${target.id}) here.`);
			await syncNow();
			const note = "Shelf/Book A/Zed linker.md";
			expect(await read(note)).toBe("See [[Link target]] here.\n");
			await updatePage(target.id, { name: "Renamed target" });
			await updatePage(linker.id, { markdown: `See [Link target](${BOOKSTACK_LINK}/link/${target.id}) here, edited in BookStack.` });
			await backgroundSync();
			await browser.pause(500);
			expect(await modalText()).toBe(""); // no conflict dialog
			expect(await read(note)).toBe("See [[Renamed target|Link target]] here, edited in BookStack.\n");
			await until(
				async () =>
					(await browser.executeObsidian(({ app }, p) => Object.keys(app.metadataCache.resolvedLinks[p] ?? {}), note)).includes(
						"Shelf/Book A/Renamed target.md",
					),
				"Obsidian resolves the link to the renamed note",
			);
			await syncNow();
			expect(await changed()).toBe(0);
		});

		it("a note deleted in Obsidian, and later another one with the same text: a deletion and a new page, never one page renamed", async () => {
			await create("Shelf/Book A/Meeting 1.md", "## Agenda\n\n- [ ] item\n");
			await syncNow();
			const first = (await pageByName("Meeting 1"))!.id;
			await trash("Shelf/Book A/Meeting 1.md");
			await browser.pause(6000); // later, not at the same moment (a move made by another program would be)
			await create("Shelf/Book A/Meeting 2.md", "## Agenda\n\n- [ ] item\n");
			await syncNow();
			const pages = await listPages();
			expect(pages.map((p) => p.id)).not.toContain(first);
			expect(pages.find((p) => p.name === "Meeting 2")?.id).not.toBe(first);
		});

		it("a note renamed in Obsidian keeps BookStack's ':' and '?' (Q: Why? → Q: Why not?)", async () => {
			const page = await createPage({ book_id: ids.book.id }, "Q: Why?", "Answer");
			await syncNow();
			expect(await read("Shelf/Book A/Q_ Why_.md")).toBe("Answer\n");
			await rename("Shelf/Book A/Q_ Why_.md", "Shelf/Book A/Q_ Why not_.md");
			await syncNow();
			expect((await getPage(page.id)).name).toBe("Q: Why not?");
		});

		it("a note moved out of the synced shelves leaves BookStack; the note itself stays as it is", async () => {
			await create("Shelf/Book A/Leaving.md", "Leaving text\n");
			await syncNow();
			const id = (await pageByName("Leaving"))!.id;
			await create("Not synced/Readme.md", "Notes kept out of BookStack\n");
			await rename("Shelf/Book A/Leaving.md", "Not synced/Leaving.md");
			await syncNow();
			expect((await listPages()).map((p) => p.id)).not.toContain(id);
			expect(await read("Not synced/Leaving.md")).toBe("Leaving text\n");
		});

		it("push only: changed on both sides, the vault's version goes to BookStack without a dialog", async () => {
			await create("Shelf/Book A/Mirrored.md", "First\n");
			await syncNow();
			const id = (await pageByName("Mirrored"))!.id;
			await setSetting("syncDirection", "push");
			try {
				await modify("Shelf/Book A/Mirrored.md", "From the vault\n");
				await updatePage(id, { markdown: "From BookStack" });
				await backgroundSync();
				await browser.pause(500);
				expect(await modalText()).toBe("");
				expect((await getPage(id)).markdown).toBe("From the vault");
			} finally {
				await setSetting("syncDirection", "both");
			}
		});

		it("[![p](pic.png)](Note.md) in Obsidian: in BookStack the image links to the page; back exactly as written", async () => {
			await writeBinary("Shelf/Book A/pic2.png", PNG);
			await create("Shelf/Book A/Image link target.md", "Target\n");
			await create("Shelf/Book A/Image link.md", "Go: [![p](pic2.png)](Image%20link%20target.md)\n");
			await syncNow();
			const target = (await pageByName("Image link target"))!;
			const page = (await pageByName("Image link"))!;
			const g = await galleryOf(page.id);
			expect(page.markdown).toBe(`Go: [![p](${g[0].url})](${BOOKSTACK_LINK}/link/${target.id})`);
			await updatePage(page.id, { markdown: page.markdown.replace("Go:", "Go now:") });
			await syncNow();
			expect(await read("Shelf/Book A/Image link.md")).toBe("Go now: [![p](pic2.png)](Image%20link%20target.md)\n");
			await syncNow();
			expect(await changed()).toBe(0);
		});
	});

	describe("plugin lifecycle", () => {
		it("settings changed on disk by another device are used at once", async () => {
			await setSetting("deletionGuard", 10);
			// another device's change arrives later than this device's own save: written right after
			// it, Obsidian's file watcher may take it for that save (seen once in 24 runs)
			await browser.pause(2000);
			await browser.executeObsidian(({ app }) => {
				const req = (window as AnyApp).require;
				const fs = req("fs");
				const path = req("path");
				const file = path.join((app.vault.adapter as AnyApp).getBasePath(), app.vault.configDir, "plugins/bookstack-sync/data.json");
				const data = JSON.parse(fs.readFileSync(file, "utf8"));
				data.deletionGuard = 7; // as Obsidian Sync / git would write it
				fs.writeFileSync(file, JSON.stringify(data, null, "\t"));
			});
			await until(
				async () => (await browser.executeObsidian(({ app }) => (app as AnyApp).plugins.plugins["bookstack-sync"].settings.deletionGuard)) === 7,
				"the plugin uses the setting from disk",
			);
		});

		it("a configuration problem: on phones a notice, once; on desktop the status bar", async () => {
			await setSetting("baseUrl", "");
			try {
				await clearNotices();
				await backgroundSync();
				if (await isMobile()) {
					await until(async () => /BookStack Sync: BookStack URL is not set\. \(see plugin settings\)/.test(await notices()), "the notice on a phone");
					await clearNotices();
					await backgroundSync();
					await browser.pause(500);
					expect(await notices()).toBe(""); // not repeated at every automatic sync
				} else {
					await until(async () => (await statusBar()).includes("BookStack ⏸"), "the status bar shows it is not syncing");
					expect(await statusDetail()).toContain("BookStack URL is not set");
					expect(await notices()).toBe(""); // automatic syncs do not pop up notices on desktop
				}
			} finally {
				await setSetting("baseUrl", "http://bookstack");
			}
			await syncNow();
			expect((await report()).errors).toEqual([]);
		});

		it("disabling the plugin during a sync stops it cleanly: no dialog left, and syncing again later is exact", async () => {
			const bulk = await createPage({ book_id: ids.book.id }, "Bulk 0", "Bulk body 0");
			for (let i = 1; i < 40; i++) await createPage({ book_id: ids.book.id }, `Bulk ${i}`, `Bulk body ${i}`);
			const before = (await listPages()).length;
			await startSyncNow();
			await until(async () => (await exists("Shelf/Book A/Bulk 0.md")) || (await exists("Shelf/Book A/Bulk 39.md")), "the sync has started");
			await browser.executeObsidian(async ({ app }) => {
				await (app as AnyApp).plugins.disablePlugin("bookstack-sync");
			});
			await browser.executeObsidian(async () => {
				await (window as AnyApp).__e2eSync?.catch(() => undefined);
			});
			expect(await modalText()).toBe("");
			const count = () =>
				browser.executeObsidian(({ app }) => app.vault.getMarkdownFiles().filter((f) => /^Bulk \d+/.test(f.basename)).length);
			const written = await count();
			await browser.pause(1500);
			expect(await count()).toBe(written); // nothing written once unloaded
			console.log(`unloaded after ${written} of 40 notes`);

			await browser.executeObsidian(async ({ app }) => {
				await (app as AnyApp).plugins.enablePlugin("bookstack-sync");
			});
			await until(async () => (await browser.executeObsidian(({ app }) => !!(app as AnyApp).plugins.plugins["bookstack-sync"])) === true, "re-enabled");
			await syncNow();
			expect(await count()).toBe(40); // every page once: no "Bulk 3 1.md"
			for (let i = 0; i < 40; i++) expect(await read(`Shelf/Book A/Bulk ${i}.md`)).toBe(`Bulk body ${i}\n`);
			expect((await listPages()).length).toBe(before); // nothing duplicated in BookStack
			expect((await getPage(bulk.id)).markdown).toBe("Bulk body 0");
			await syncNow();
			expect(await changed()).toBe(0);
		});
	});
});
