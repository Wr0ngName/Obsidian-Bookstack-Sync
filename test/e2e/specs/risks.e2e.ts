/**
 * The highest risks of docs/RISKS.md that only a real Obsidian can show:
 * - N1/N2: the connection lost, or BookStack failing, at any point of a sync — then a normal
 *   sync: nothing duplicated, nothing lost, nothing left half-done;
 * - F1: pages written with BookStack's visual editor are never re-sent unless edited;
 * - F2: a note with everything Obsidian users write survives both ways unchanged.
 *
 * Failures are injected the simplest way: the request function of the plugin's BookStack client
 * fails from a chosen request on (nothing in the plugin is changed for it).
 */
import { browser, expect } from "@wdio/globals";
import { bs, galleryOf, getPage, listPages, pageByName, PNG, seed, updatePage, wipe } from "../support/bookstack";
import { backgroundSync, clickModalButton, create, finishSync, modalText, modify, notices, openNote, read, startSyncNow, syncNow, until } from "../support/obsidian";

type AnyApp = any;

/** From request number `from` of the next syncs, every request fails like a dropped connection (or a 502). */
const failFrom = (from: number, kind: "network" | "502") =>
	browser.executeObsidian(
		({ app }, f, k) => {
			const plugin = (app as AnyApp).plugins.plugins["bookstack-sync"];
			const w = window as AnyApp;
			w.__e2eMakeClient ??= plugin.makeClient.bind(plugin);
			w.__e2eRequests = 0;
			plugin.makeClient = () => {
				const client = w.__e2eMakeClient();
				const send = client.transport;
				client.transport = async (req: unknown) => {
					if (++w.__e2eRequests >= f) {
						if (k === "network") throw new Error("net::ERR_INTERNET_DISCONNECTED (test)");
						return { status: 502, headers: {}, text: "Bad Gateway" };
					}
					return send(req);
				};
				return client;
			};
		},
		from,
		kind,
	);
/** Requests whose address contains `match` take `ms` longer (a slow connection), for the next syncs. */
const slowDown = (match: string, ms: number) =>
	browser.executeObsidian(
		({ app }, m, d) => {
			const plugin = (app as AnyApp).plugins.plugins["bookstack-sync"];
			const w = window as AnyApp;
			w.__e2eMakeClient ??= plugin.makeClient.bind(plugin);
			plugin.makeClient = () => {
				const client = w.__e2eMakeClient();
				const send = client.transport;
				client.transport = async (req: { url: string }) => {
					if (req.url.includes(m)) await new Promise((r) => setTimeout(r, d));
					return send(req);
				};
				return client;
			};
		},
		match,
		ms,
	);
const connectionBack = () =>
	browser.executeObsidian(({ app }) => {
		const w = window as AnyApp;
		if (w.__e2eMakeClient) (app as AnyApp).plugins.plugins["bookstack-sync"].makeClient = w.__e2eMakeClient;
	});
const report = () =>
	browser.executeObsidian(({ app }) => {
		const r = (app as AnyApp).plugins.plugins["bookstack-sync"].lastReport;
		return r as { errors: unknown[]; pushed: number; pulled: number; createdLocal: number; createdRemote: number; renamedOrMoved: number; deletedLocal: number; deletedRemote: number; downloaded: number };
	});
const changed = async () => {
	const r = await report();
	return r.pushed + r.pulled + r.createdLocal + r.createdRemote + r.renamedOrMoved + r.deletedLocal + r.deletedRemote + r.downloaded;
};
const writeBinary = (path: string, bytes: Buffer) =>
	browser.executeObsidian(
		async ({ app }, p, b) => {
			const f = app.vault.getFileByPath(p);
			const data = new Uint8Array(b).buffer;
			if (f) await app.vault.modifyBinary(f, data);
			else await app.vault.createBinary(p, data);
		},
		path,
		Array.from(bytes),
	);

let ids: Awaited<ReturnType<typeof seed>>;

describe("risks (real Obsidian)", () => {
	before(async () => {
		await wipe();
		ids = await seed();
		await syncNow();
	});
	afterEach(async () => {
		await connectionBack();
	});

	describe("N1/N2: the connection lost or BookStack failing in the middle of a sync", () => {
		// the requests of one sync: listing, then each new page (create, upload, update)… a failure
		// at each of these points in turn
		for (const kind of ["network", "502"] as const) {
			for (const from of [4, 8, 12, 16, 20]) {
				it(`${kind === "network" ? "connection lost" : "BookStack answering 502"} from request ${from}: the next sync completes everything once`, async () => {
					const tag = `${kind} ${from}`;
					const notes = [1, 2, 3].map((i) => `Shelf/Book A/New ${tag} ${i}.md`);
					for (const [i, n] of notes.entries()) {
						await writeBinary(`Shelf/Book A/pic ${tag} ${i}.png`, PNG);
						await create(n, `Note ${i}\n\n![[pic ${tag} ${i}.png]]\n\nSee [[Intro]].\n`);
					}
					await modify("Shelf/Book A/Chapter 1/Details.md", `Details edited (${tag})\n`);
					await failFrom(from, kind);
					await syncNow(); // fails part-way: reported, nothing thrown at the user beyond the notice
					await connectionBack();
					await syncNow();
					expect((await report()).errors).toEqual([]);
					await syncNow();
					expect(await changed()).toBe(0); // settled
					for (const [i] of notes.entries()) {
						const pages = (await listPages()).filter((p) => p.name === `New ${tag} ${i + 1}`);
						expect(pages).toHaveLength(1); // never duplicated
						const page = await getPage(pages[0].id);
						expect(page.markdown).not.toContain("![["); // its image is BookStack's
						expect(page.markdown).toContain(`/link/${ids.intro.id}`); // its link a BookStack link
						expect(await galleryOf(page.id)).toHaveLength(1); // its image uploaded once
						expect(await read(notes[i])).toBe(`Note ${i}\n\n![[pic ${tag} ${i}.png]]\n\nSee [[Intro]].\n`); // never rewritten
					}
					expect((await getPage(ids.details.id)).markdown).toBe(`Details edited (${tag})`);
				});
			}
		}
	});

	describe("D3: sync data from another device (or shared by an earlier version)", () => {
		it("a note missing here is downloaded again, its page never deleted; afterwards deletions apply as always", async () => {
			await create("Shelf/Book A/Arriving later.md", "Copied by Obsidian Sync later\n");
			await syncNow();
			const page = (await pageByName("Arriving later"))!;
			// what this device would find after updating from 1.1.2 with the plugin folder synced from
			// another device: only the shared file, and a note not copied yet
			// (with the plugin stopped, as during an update: a running plugin would save its data back)
			await browser.executeObsidian(async ({ app }) => {
				const a = app.vault.adapter;
				const dir = (app as AnyApp).plugins.plugins["bookstack-sync"].manifest.dir as string;
				const instance = (app as AnyApp).plugins.plugins["bookstack-sync"];
				await (app as AnyApp).plugins.disablePlugin("bookstack-sync");
				await instance.saveChain; // its last save (on unload) is done
				const own = (await a.list(dir)).files.find((f: string) => /bookstack-sync\.[0-9a-f-]{36}\.json$/.test(f))!;
				await a.write(`${dir}/bookstack-sync.json`, await a.read(own));
				await a.remove(own);
				await a.remove("Shelf/Book A/Arriving later.md");
				await (app as AnyApp).plugins.enablePlugin("bookstack-sync");
			});
			await until(async () => (await browser.executeObsidian(({ app }) => !!(app as AnyApp).plugins.plugins["bookstack-sync"]?.syncState)) === true, "reloaded");
			await syncNow();
			expect((await listPages()).some((p) => p.id === page.id)).toBe(true); // never deleted
			expect(await read("Shelf/Book A/Arriving later.md")).toBe("Copied by Obsidian Sync later\n"); // downloaded again
			// from now on the sync data is this device's own: a deletion here is a deletion
			await browser.executeObsidian(async ({ app }) => {
				await app.fileManager.trashFile(app.vault.getAbstractFileByPath("Shelf/Book A/Arriving later.md")!);
			});
			await syncNow();
			expect((await listPages()).some((p) => p.id === page.id)).toBe(false);
		});
	});

	describe("C2: typing in the open note while a sync downloads it", () => {
		it("what is typed is never overwritten, BookStack's edit is not lost: the next sync asks", async () => {
			const note = "Shelf/Book A/Typing.md";
			await create(note, "Start\n");
			await syncNow();
			const page = (await pageByName("Typing"))!;
			await openNote(note);
			await updatePage(page.id, { markdown: "Start, edited in BookStack" });
			// the page's download is slow; the user types and Obsidian saves meanwhile
			await slowDown(`/api/pages/${page.id}`, 3000);
			await startSyncNow();
			await browser.pause(1000);
			await browser.executeObsidian(async ({ app, obsidian }) => {
				const view = app.workspace.getActiveViewOfType(obsidian.MarkdownView)!;
				view.editor.replaceRange(", typed while syncing", { line: 0, ch: 5 });
				await view.save();
			});
			await finishSync();
			await connectionBack();
			expect(await read(note)).toBe("Start, typed while syncing\n"); // never overwritten
			expect((await getPage(page.id)).markdown).toBe("Start, edited in BookStack"); // nor BookStack's edit
			// both versions now differ: the next sync asks, showing both; the answer is applied
			await backgroundSync();
			await until(async () => (await modalText()).includes("Sync conflict"), "the conflict dialog");
			expect(await modalText()).toContain("typed while syncing");
			expect(await modalText()).toContain("edited in BookStack");
			await clickModalButton("Keep Obsidian version");
			await until(async () => (await modalText()) === "", "the dialog closes");
			await until(async () => (await getPage(page.id)).markdown === "Start, typed while syncing", "the answer is applied");
		});
	});

	describe("M6: the sync data file corrupted (a crash while it was written)", () => {
		it("backed up, said, and the next sync re-pairs everything: nothing duplicated, nothing deleted", async () => {
			const before = (await listPages()).map((p) => p.id).sort();
			await browser.executeObsidian(async ({ app }) => {
				const a = app.vault.adapter;
				const plugins = (app as AnyApp).plugins;
				const dir = plugins.plugins["bookstack-sync"].manifest.dir as string;
				const instance = plugins.plugins["bookstack-sync"];
				await plugins.disablePlugin("bookstack-sync");
				await instance.saveChain; // its last save (on unload) is done
				const own = (await a.list(dir)).files.find((f: string) => /bookstack-sync\.[0-9a-f-]{36}\.json$/.test(f))!;
				await a.write(own, '{"version":2,"entries":[{"type":"page","id":');
				await plugins.enablePlugin("bookstack-sync");
			});
			await until(async () => /sync data was unreadable|state file was unreadable/.test(await notices()), "the notice");
			await syncNow();
			expect((await listPages()).map((p) => p.id).sort()).toEqual(before);
			await syncNow();
			expect(await changed()).toBe(0);
		});
	});

	describe("F1: pages written with BookStack's visual editor", () => {
		it("pulled as notes, never re-sent unless edited (re-sending would turn them into Markdown pages)", async () => {
			const html =
				'<h2 id="a">Visual page</h2><p>Text with <strong>bold</strong>, <span style="color: rgb(224, 62, 45);">colour</span> and a <a href="https://example.com">link</a>.</p>' +
				'<table><tbody><tr><td>A</td><td>B</td></tr><tr><td>1</td><td>2</td></tr></tbody></table>' +
				'<p class="callout info">An info callout</p><ul><li>one</li><li>two</li></ul>';
			const page = await bs<{ id: number }>("POST", "pages", { book_id: ids.book.id, name: "Visual page", html });
			const before = await bs<{ revision_count: number; editor: string; html: string }>("GET", `pages/${page.id}`);
			await syncNow();
			const text = await read("Shelf/Book A/Visual page.md");
			expect(text).toContain("**bold**");
			expect(text).toContain("An info callout");
			for (let i = 0; i < 2; i++) await syncNow();
			const after = await bs<{ revision_count: number; editor: string; html: string }>("GET", `pages/${page.id}`);
			expect([after.revision_count, after.editor]).toEqual([before.revision_count, before.editor]); // untouched
			expect(after.html).toBe(before.html);
			// edited in Obsidian: sent (as Markdown — documented), the edit is there
			await modify("Shelf/Book A/Visual page.md", text.replace("An info callout", "An info callout, edited in Obsidian"));
			await syncNow();
			expect((await getPage(page.id)).markdown).toContain("An info callout, edited in Obsidian");
		});
	});

	describe("F2: a note with everything Obsidian users write", () => {
		const NOTE = "Shelf/Book A/Everything.md";
		const TEXT = [
			"---",
			"aliases:",
			"  - Kitchen sink",
			"rating: 4",
			"done: false",
			"due: 2024-12-01",
			"cssclasses:",
			"  - wide",
			"tags:",
			"  - project/x",
			"---",
			"# Everything",
			"",
			"> [!note] A callout",
			"> with **bold**, `code` and a [[Intro]] link",
			"",
			"| Col A | Col B |",
			"| --- | ---: |",
			"| 1 | ![[pic everything.png\\|50]] |",
			"",
			"- [ ] task one",
			"- [x] task done",
			"  - nested item",
			"",
			"1. first",
			"2. second",
			"",
			"Footnote ref[^1]. Inline math $e^{i\\pi}+1=0$ and a block:",
			"",
			"$$",
			"\\int_0^1 x\\,dx",
			"$$",
			"",
			"%% a comment with #notatag %%",
			"",
			'<div class="x">raw <b>html</b></div>',
			"",
			"A paragraph with a block id ^blockid",
			"",
			"[[Intro#Hello|a heading link]], [[Chapter 1/Details|Details]] and ![[Intro]]",
			"",
			"==highlight== ~~strike~~ *em* **strong** #inline-tag",
			"",
			"```python",
			"print('[[not a link]] #nottag')",
			"```",
			"",
			"[^1]: The footnote.",
			"",
		].join("\n");

		it("sent to BookStack and pulled back after a BookStack edit: unchanged, properties intact", async () => {
			await writeBinary("Shelf/Book A/pic everything.png", PNG);
			await create(NOTE, TEXT);
			await syncNow();
			const page = (await pageByName("Everything"))!;
			expect(page.markdown).toContain("> [!note] A callout");
			expect(page.markdown).toContain(`{{@${ids.intro.id}}}`); // the embedded note: a BookStack include
			expect(page.markdown).toContain("print('[[not a link]] #nottag')"); // code untouched
			expect(page.markdown).not.toContain("rating: 4"); // properties never go to BookStack
			// exactly the tags Obsidian itself lists for the note (it counts tags inside %% comments too)
			const obsidianTags = await browser.executeObsidian(
				({ app, obsidian }, p) => (obsidian.getAllTags(app.metadataCache.getCache(p)!) ?? []).map((t: string) => t.replace(/^#/, "").toLowerCase()),
				NOTE,
			);
			const asObsidian = (t: { name: string; value: string }) => (t.value ? `${t.name}/${t.value}` : t.name).toLowerCase();
			expect(page.tags.map(asObsidian).sort()).toEqual([...new Set(obsidianTags)].sort());
			await syncNow();
			expect(await changed()).toBe(0);
			// a colleague adds a line in BookStack: the note gets exactly that line, nothing else changes
			await updatePage(page.id, { markdown: page.markdown + "\n\nAdded in BookStack." });
			await syncNow();
			expect(await read(NOTE)).toBe(TEXT.replace(/\n$/, "") + "\n\nAdded in BookStack.\n");
			const props = await browser.executeObsidian(({ app }, p) => app.metadataCache.getCache(p)?.frontmatter ?? {}, NOTE);
			expect(props).toMatchObject({ rating: 4, done: false, aliases: ["Kitchen sink"], cssclasses: ["wide"], tags: ["project/x"] });
			await syncNow();
			expect(await changed()).toBe(0);
			await until(async () => (await read(NOTE)).includes("Added in BookStack."), "stable");
		});
	});
});
