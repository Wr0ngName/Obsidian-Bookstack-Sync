/**
 * Real-world names and settings, judged by Obsidian itself.
 *
 * BookStack content with the names people really use (& # % ( ) [ ] ^ + , ' accents emoji), in a
 * sync folder ("bookstack/", like a real vault), under every attachment-location setting and link
 * style. After a sync, Obsidian's OWN link resolution must find every link and every image of
 * every synced note; files must be where the setting says; sending every note back must give
 * BookStack the same content; and a second sync must change nothing.
 * Problems are collected and reported together (not one failure at a time).
 */
import { browser, expect } from "@wdio/globals";
import {
	BOOKSTACK_LINK,
	createBook,
	createChapter,
	createPage,
	createShelf,
	firstHeadingAnchor,
	getPage,
	updatePage,
	uploadImage,
	wipe,
} from "../support/bookstack";
import { syncNow } from "../support/obsidian";

type AnyApp = any;

const CONFIGS = [
	{ label: "vault root", attachments: "/", markdownLinks: false, format: "shortest" },
	{ label: "same folder", attachments: "./", markdownLinks: false, format: "shortest" },
	{ label: "subfolder", attachments: "./_attachments", markdownLinks: false, format: "shortest" },
	{ label: "fixed folder", attachments: "Files/Attachments", markdownLinks: false, format: "shortest" },
	{ label: "markdown relative", attachments: "./_attachments", markdownLinks: true, format: "relative" },
	{ label: "markdown absolute", attachments: "./_attachments", markdownLinks: true, format: "absolute" },
];
const BOOKS = ["DIY & Handcrafting", "C# Guide", "50% Done", "Café [beta]", "Tools (old)", "a^b + c, d's", "Emoji 🚀"];
const PAGES = ["Page & Co", "Q&A #2", "Résumé (v2)", "Notes [draft]"];
const IMAGES = ["pin & out #1.png", "photo (2).png", "café.png"];

interface Made {
	shelf: string;
	pages: { id: number; markdown: string }[];
}

/** One shelf of nasty names: per book a page (plain image) and a page in a chapter (editor-style image), linked to each other, to a heading, and to the next book. */
async function makeShelf(i: number): Promise<Made> {
	const books: { id: number; p1: number; p2: number }[] = [];
	for (const [b, name] of BOOKS.entries()) {
		const book = await createBook(name);
		const chapter = await createChapter(book.id, `Ch. #1 & more (${b})`);
		const p1 = await createPage({ book_id: book.id }, PAGES[b % PAGES.length], "placeholder");
		const p2 = await createPage({ chapter_id: chapter.id }, PAGES[(b + 1) % PAGES.length], "# Heading & stuff (1)\n\nplaceholder");
		books.push({ id: book.id, p1: p1.id, p2: p2.id });
	}
	const shelfName = `Shelf ${i} & Co`;
	await createShelf(shelfName, books.map((b) => b.id));
	const pages: Made["pages"] = [];
	for (const [b, book] of books.entries()) {
		const next = books[(b + 1) % books.length];
		const img1 = await uploadImage(book.p1, IMAGES[b % IMAGES.length]);
		const img2 = await uploadImage(book.p2, IMAGES[(b + 1) % IMAGES.length]);
		const scaled = img2.url.replace(/\/([^/]+)$/, "/scaled-1680-/$1");
		const anchor = await firstHeadingAnchor(book.p2);
		const md1 =
			`Intro with ![${IMAGES[b % IMAGES.length]}](${img1.url})\n\n` +
			`See [the chapter page](${BOOKSTACK_LINK}/link/${book.p2}), its [heading](${BOOKSTACK_LINK}/link/${book.p2}#${anchor}) ` +
			`and [the next book](${BOOKSTACK_LINK}/link/${next.p1}).`;
		const md2 = `# Heading & stuff (1)\n\n[![${IMAGES[(b + 1) % IMAGES.length]}](${scaled})](${img2.url})\n\nBack to [the book page](${BOOKSTACK_LINK}/link/${book.p1}).`;
		await updatePage(book.p1, { markdown: md1 });
		await updatePage(book.p2, { markdown: md2 });
		pages.push({ id: book.p1, markdown: md1 }, { id: book.p2, markdown: md2 });
	}
	return { shelf: shelfName, pages };
}

/** Labels aside (a downloaded image is labelled with its file name), the same markup. */
const skeleton = (md: string) => md.replace(/!\[[^\]\n]*\]\(/g, "![](").replace(/\[[^\]\n]*\]\(/g, "[](").trim();

describe("real-world names and settings (Obsidian's own link resolution)", () => {
	const made: { config: (typeof CONFIGS)[number]; shelf: Made }[] = [];
	const problems: string[] = [];

	before(async () => {
		await wipe();
		await browser.executeObsidian(async ({ app }) => {
			if (!app.vault.getAbstractFileByPath("bookstack")) await app.vault.createFolder("bookstack");
			const p = (app as AnyApp).plugins.plugins["bookstack-sync"];
			Object.assign(p.settings, { syncRoot: "bookstack", syncTargets: [], confirmNextDeletions: false, deletionGuard: 1000 });
			await p.saveSettings();
		});
	});

	it("each setting: every link and image of every synced note is found by Obsidian, files where the setting says", async () => {
		for (const [i, config] of CONFIGS.entries()) {
			const shelf = await makeShelf(i);
			made.push({ config, shelf });
			await browser.executeObsidian(
				async ({ app }, c, s) => {
					const v = app.vault as AnyApp;
					v.setConfig("attachmentFolderPath", c.attachments);
					v.setConfig("useMarkdownLinks", c.markdownLinks);
					v.setConfig("newLinkFormat", c.format);
					const p = (app as AnyApp).plugins.plugins["bookstack-sync"];
					p.settings.syncTargets = [...p.settings.syncTargets, s];
					await p.saveSettings();
				},
				config,
				shelf.shelf,
			);
			await syncNow();
			await browser.pause(1500); // let Obsidian index what the sync wrote
			const found = await browser.executeObsidian(
				({ app }, s, c) => {
					const out: string[] = [];
					const notes = app.vault.getMarkdownFiles().filter((f) => f.path.startsWith(`bookstack/${s}/`));
					if (notes.length === 0) out.push(`no note synced for ${s}`);
					for (const n of notes) {
						const unresolved = Object.keys(app.metadataCache.unresolvedLinks[n.path] ?? {});
						if (unresolved.length) out.push(`[${c.label}] ${n.path}: Obsidian cannot find ${JSON.stringify(unresolved)}`);
						const resolved = Object.keys(app.metadataCache.resolvedLinks[n.path] ?? {});
						const files = resolved.filter((r) => !r.endsWith(".md"));
						if (files.length === 0) out.push(`[${c.label}] ${n.path}: its image is not linked to any vault file`);
						for (const f of files) {
							const dir = n.path.slice(0, n.path.lastIndexOf("/"));
							const want =
								c.attachments === "/" ? "" : c.attachments === "./" ? dir : c.attachments.startsWith("./") ? `${dir}/${c.attachments.slice(2)}` : c.attachments;
							const got = f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "";
							if (got !== want) out.push(`[${c.label}] ${f}: expected in "${want}"`);
						}
						if (resolved.filter((r) => r.endsWith(".md")).length === 0) out.push(`[${c.label}] ${n.path}: its note links resolve to no note`);
					}
					return out;
				},
				shelf.shelf,
				config,
			);
			problems.push(...found);
		}
		expect(problems).toEqual([]);
	});

	it("sending every note back gives BookStack the same content; a second sync changes nothing", async () => {
		await browser.executeObsidian(async ({ app }) => {
			for (const f of app.vault.getMarkdownFiles().filter((n) => n.path.startsWith("bookstack/"))) {
				await app.vault.process(f, (t) => t.replace(/\n*$/, "\n\nEdited in Obsidian.\n"));
			}
		});
		await syncNow();
		for (const { config, shelf } of made) {
			for (const p of shelf.pages) {
				const remote = (await getPage(p.id)).markdown;
				const want = `${p.markdown}\n\nEdited in Obsidian.`;
				if (skeleton(remote) !== skeleton(want)) problems.push(`[${config.label}] page ${p.id} in BookStack:\n  got  ${JSON.stringify(remote)}\n  want ${JSON.stringify(want)}`);
				if (/bookstack\/|_attachments|\.md\)|%20/.test(remote.replace(/https?:\/\/\S+/g, ""))) problems.push(`[${config.label}] page ${p.id}: a vault path leaked into BookStack: ${remote}`);
			}
		}
		await syncNow();
		const again = await browser.executeObsidian(({ app }) => {
			const r = (app as AnyApp).plugins.plugins["bookstack-sync"].lastReport;
			return { pushed: r.pushed, pulled: r.pulled, created: r.createdLocal + r.createdRemote, moved: r.renamedOrMoved, deleted: r.deletedLocal + r.deletedRemote, downloaded: r.downloaded, repaired: r.repairedLinks, errors: r.errors, warnings: r.warnings };
		});
		const busy = Object.entries(again).filter(([, v]) => (Array.isArray(v) ? v.length > 0 : v !== 0));
		if (busy.length) problems.push(`second sync was not a no-op: ${JSON.stringify(Object.fromEntries(busy))}`);
		expect(problems).toEqual([]);
	});
});
