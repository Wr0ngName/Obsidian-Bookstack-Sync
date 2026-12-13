/**
 * Every behaviour of the 1.1.1 review, for every kind of user × sync direction × names with the
 * characters people really use × vault root or a sync folder with such a name. BookStack's side
 * is changed by an admin; the sync runs with the user's own token.
 *
 * Each case checks its expected outcome for what the user may do, and the same invariants:
 * no error, no conflict question in a case that is none, nothing lost (the user's text is in
 * the vault or in BookStack), and two more syncs change nothing and retry no refused action.
 */
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { obsidianLinkPath } from "../../src/core/assets";
import { parseNote } from "../../src/core/content";
import { findNoteLinks } from "../../src/core/links";
import { sanitizeName } from "../../src/core/names";
import type { Direction, SyncReport } from "../../src/core/engine";
import { changes, Ctx, makeClient, makeCtx, roleClient, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

type Role = "admin" | "editor" | "viewer" | "nodelete" | "nocreate" | "noupdate";
const CAN: Record<Role, { update: boolean; createPage: boolean; deletePage: boolean }> = {
	admin: { update: true, createPage: true, deletePage: true },
	editor: { update: true, createPage: true, deletePage: true },
	viewer: { update: false, createPage: false, deletePage: false },
	nodelete: { update: true, createPage: true, deletePage: false },
	nocreate: { update: true, createPage: false, deletePage: true },
	noupdate: { update: false, createPage: true, deletePage: true },
};
const DIRECTIONS: Direction[] = ["both", "pull", "push"];
const PNG1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==", "base64");
const PNG2 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEUlEQVR4nGP4z8DwnwEIGBgAJ/oD/a2lzZ8AAAAASUVORK5CYII=",
	"base64",
);

// names as people write them: "#", "&", "%", brackets, parentheses, accents, emoji
const TARGET = "Café #1 & (draft) [v2] 100% ünï 🚀";
const RENAMED = "Café #2 & (final) [v3] 50% ünï ✅";
const LINKER = "Zed linker — ü & co";

const admin = makeClient();
let ctx: Ctx | undefined;

beforeAll(async () => {
	await waitForBookStack();
});
afterEach(async () => {
	await ctx?.cleanup();
	ctx = undefined;
});

interface Env {
	ctx: Ctx;
	seed: Awaited<ReturnType<typeof seedRemote>>;
	dir: Direction;
	can: (typeof CAN)[Role];
	/** real vault path for an engine path (inside the sync folder) */
	v: (p: string) => string;
	sync: () => Promise<SyncReport>;
}

async function setUp(role: Role, dir: Direction, root: string, prepare?: (seed: Env["seed"]) => Promise<void>): Promise<Env> {
	await wipeBookStack(admin);
	const seed = await seedRemote(admin, "Shelf");
	if (prepare) await prepare(seed);
	ctx = await makeCtx(["Shelf"], { root });
	if (root) await ctx.vault.mkdir(root);
	ctx.api = roleClient(role);
	const c = ctx;
	// a push-only vault was filled before (push only never downloads): the first sync is two-way
	const first = await c.sync(dir === "push" ? "both" : dir);
	expect(first.errors).toEqual([]);
	return { ctx: c, seed, dir, can: CAN[role], v: (p) => (root ? `${root}/${p}` : p), sync: () => c.sync(dir) };
}

/** Two more syncs: nothing changes, nothing errors, nothing refused is tried again, nothing asked. */
async function settled(env: Env): Promise<void> {
	for (let i = 0; i < 2; i++) {
		const r = await env.sync();
		expect(r.errors).toEqual([]);
		expect(changes(r)).toBe(0);
		expect(r.refused.filter((x) => !x.held)).toEqual([]);
	}
	expect(env.ctx.conflicts).toEqual([]);
}

const local = (bookstackName: string) => sanitizeName(bookstackName);

function scenarios(role: Role, root: string) {
	for (const dir of DIRECTIONS) {
		describe(`${dir}`, () => {
			it("a page renamed in BookStack while the page linking to it was edited there (Obsidian updates its links): no conflict", async () => {
				let target = 0;
				let linker = 0;
				const env = await setUp(role, dir, root, async (s) => {
					target = (await admin.createPage({ book_id: s.book.id }, TARGET, "Target body", [])).id;
					linker = (await admin.createPage({ book_id: s.book.id }, LINKER, `See [x](${admin.baseUrl}/link/${target}) here.`, [])).id;
				});
				env.ctx.vault.updateLinksOnRename = true;
				const note = env.v(`Shelf/Book A/${local(LINKER)}.md`);
				/** the note its (only) link leads to, by the vault's own resolution */
				const linkTarget = async () => {
					const l = findNoteLinks(parseNote(await env.ctx.vault.read(note)).body)[0];
					return l ? env.ctx.vault.resolveLink(l.linkpath, note) : null;
				};
				expect(await linkTarget()).toBe(env.v(`Shelf/Book A/${local(TARGET)}.md`));
				await admin.updatePage(target, { name: RENAMED });
				await admin.updatePage(linker, { markdown: `See [x](${admin.baseUrl}/link/${target}) here, edited in BookStack.` });
				const r = await env.sync();
				expect(r.errors).toEqual([]);
				expect(env.ctx.conflicts).toEqual([]);
				if (dir !== "push") {
					expect(await env.ctx.vault.read(note)).toMatch(/ here, edited in BookStack\.\n$/);
					expect(await linkTarget()).toBe(env.v(`Shelf/Book A/${local(RENAMED)}.md`)); // the link works
				} else {
					// push only: BookStack's edit is not downloaded (reported), and stays in BookStack
					expect(r.warnings.join("\n")).toMatch(/changed in BookStack — not downloaded/);
					expect((await admin.getPageContent(linker)).markdown).toContain("edited in BookStack");
				}
				await settled(env);
			});

			it("an image changed in Obsidian while the text was edited in BookStack", async () => {
				let page = 0;
				let image = 0;
				const env = await setUp(role, dir, root, async (s) => {
					page = (await admin.createPage({ book_id: s.book.id }, "Radar ü & (1)", "placeholder", [])).id;
					const img = await admin.uploadImage(page, "radar ü (1).png", new Uint8Array(PNG1));
					image = img.id;
					await admin.updatePage(page, { markdown: `Radar intro\n\n![Radar](${img.url})` });
				});
				const note = env.v(`Shelf/Book A/${local("Radar ü & (1)")}.md`);
				const text = await env.ctx.vault.read(note);
				const file = (await env.ctx.vault.tree()).find((p) => p.endsWith(".png"))!;
				expect(text).toContain("Radar intro");
				await env.ctx.vault.put(file, PNG2);
				await admin.updatePage(page, { markdown: (await admin.getPageContent(page)).markdown.replace("Radar intro", "Radar intro, edited in BookStack") });
				const r = await env.sync();
				expect(r.errors).toEqual([]);
				expect(env.ctx.conflicts).toEqual([]);
				const remote = (await admin.getPageContent(page)).markdown;
				const remoteImage = Buffer.from(await admin.downloadImage(image));
				if (dir === "both") {
					expect(await env.ctx.vault.read(note)).toContain("Radar intro, edited in BookStack"); // BookStack's text kept
					expect(remote).toContain("Radar intro, edited in BookStack"); // never pushed over
					expect(remoteImage.equals(env.can.update ? PNG2 : PNG1)).toBe(true);
				} else if (dir === "pull") {
					expect(await env.ctx.vault.read(note)).toContain("Radar intro, edited in BookStack");
					expect(remoteImage.equals(PNG1)).toBe(true); // nothing sent
				} else {
					// push only: BookStack mirrors the vault
					expect(await env.ctx.vault.read(note)).toBe(text);
					if (env.can.update) {
						expect(remote).not.toContain("edited in BookStack");
						expect(remoteImage.equals(PNG2)).toBe(true);
					} else {
						expect(remote).toContain("edited in BookStack");
					}
				}
				expect(Buffer.from(await env.ctx.vault.readBinary(file)).equals(dir === "pull" ? PNG2 : PNG2)).toBe(true); // the user's image never lost
				await settled(env);
			});

			it("a note moved out of the synced shelves (to a folder that is not a shelf)", async () => {
				let page = 0;
				const name = "Leaving #1 & (x) ü";
				const env = await setUp(role, dir, root, async (s) => {
					page = (await admin.createPage({ book_id: s.book.id }, name, "Leaving text", [])).id;
				});
				const from = `Shelf/Book A/${local(name)}.md`;
				const to = `Elsewhere ünï & co/${local(name)}.md`;
				await env.ctx.vault.mkdir(env.v("Elsewhere ünï & co"));
				await env.ctx.vault.rename(env.v(from), env.v(to));
				env.ctx.hint(from, to);
				const r = await env.sync();
				expect(r.errors).toEqual([]);
				expect(await env.ctx.vault.read(env.v(to))).toBe("Leaving text\n"); // the note itself: never touched
				const exists = (await admin.listPages()).some((p) => p.id === page);
				if (dir !== "pull" && env.can.deletePage) {
					expect(exists).toBe(false);
				} else {
					expect(exists).toBe(true); // pull only never deletes in BookStack; a refusal keeps it
					if (dir !== "pull") expect(r.refused.map((x) => x.op)).toContain("delete");
				}
				await settled(env);
			});

			it("a note renamed in the vault keeps BookStack's characters", async () => {
				let page = 0;
				const name = "Q: Café #1 / (x)?";
				const env = await setUp(role, dir, root, async (s) => {
					page = (await admin.createPage({ book_id: s.book.id }, name, "Answer", [])).id;
				});
				const from = `Shelf/Book A/${local(name)}.md`;
				expect(from).toBe("Shelf/Book A/Q_ Café ＃1 _ (x)_.md");
				const to = "Shelf/Book A/Q_ Café ＃1 _ (x) now_.md";
				await env.ctx.vault.rename(env.v(from), env.v(to));
				env.ctx.hint(from, to);
				const r = await env.sync();
				expect(r.errors).toEqual([]);
				const remoteName = (await admin.getPage(page)).name;
				if (dir !== "pull" && env.can.update) expect(remoteName).toBe("Q: Café #1 / (x) now?");
				else expect(remoteName).toBe(name);
				expect(await env.ctx.vault.read(env.v(to))).toBe("Answer\n");
				await settled(env);
			});

			it("the sync data is lost: pages with images and links pair again, nothing sent, downloaded or asked", async () => {
				let alpha = 0;
				const env = await setUp(role, dir, root, async (s) => {
					const zeta = await admin.createPage({ book_id: s.book.id }, "Zeta & co ü", "Last page", []);
					alpha = (await admin.createPage({ book_id: s.book.id }, "Alpha #1 (ü)", "placeholder", [])).id;
					const img = await admin.uploadImage(alpha, "diagram ü (1).png", new Uint8Array(PNG1));
					await admin.updatePage(alpha, { markdown: `See [Zeta](${admin.baseUrl}/link/${zeta.id}).\n\n![Diagram](${img.url})` });
				});
				const before = await env.ctx.vault.tree();
				const galleryBefore = (await admin.request<{ data: unknown[] }>("GET", `image-gallery?filter[uploaded_to]=${alpha}`)).data.length;
				env.ctx.saved = null;
				const r = await env.sync();
				expect(r.errors).toEqual([]);
				expect(env.ctx.conflicts).toEqual([]);
				expect([r.downloaded, r.createdRemote, r.createdLocal, r.pushed, r.pulled]).toEqual([0, 0, 0, 0, 0]);
				expect(await env.ctx.vault.tree()).toEqual(before);
				expect((await admin.request<{ data: unknown[] }>("GET", `image-gallery?filter[uploaded_to]=${alpha}`)).data.length).toBe(galleryBefore);
				await settled(env);
			});

			it("a link whose text is an image, written in Obsidian, in a new note", async () => {
				const env = await setUp(role, dir, root);
				await env.ctx.vault.put(env.v("Shelf/Book A/pic ü (1).png"), PNG1);
				const text = `Go: [![p](${obsidianLinkPath("pic ü (1).png")})](Intro.md)\n`;
				await env.ctx.vault.put(env.v("Shelf/Book A/Pic link & ü.md"), text);
				const r = await env.sync();
				expect(r.errors).toEqual([]);
				const page = (await admin.listPages()).find((p) => p.name === "Pic link & ü");
				if (dir === "pull" || !env.can.createPage) {
					expect(page).toBeUndefined();
				} else {
					expect(page).toBeDefined();
					const md = (await admin.getPageContent(page!.id)).markdown;
					if (env.can.update) {
						expect(md).toMatch(new RegExp(`^Go: \\[!\\[p\\]\\(http[^)]+/uploads/images/[^)]+\\)\\]\\(http[^)]+/link/${env.seed.p1.id}\\)$`));
					} else {
						expect(r.refused.map((x) => x.op)).toContain("update"); // the files and links need an update
					}
				}
				expect(await env.ctx.vault.read(env.v("Shelf/Book A/Pic link & ü.md"))).toBe(text); // never rewritten
				await settled(env);
			});

			it("a note deleted in Obsidian and later another one with the same text: never one page renamed", async () => {
				let first = 0;
				const env = await setUp(role, dir, root, async (s) => {
					first = (await admin.createPage({ book_id: s.book.id }, "Meeting #1 ü", "## Agenda\n\n- [ ] item", [])).id;
				});
				const a = `Shelf/Book A/${local("Meeting #1 ü")}.md`;
				const b = `Shelf/Book A/${local("Meeting #2 ü")}.md`;
				const text = await env.ctx.vault.read(env.v(a));
				await env.ctx.vault.rm(env.v(a));
				await env.ctx.vault.put(env.v(b), text);
				const saved = JSON.parse(env.ctx.saved!) as Record<string, unknown>;
				const t = Date.now();
				env.ctx.saved = JSON.stringify({ ...saved, vanished: { [a]: t - 60000 }, appeared: { [b]: t } });
				const r = await env.sync();
				expect(r.errors).toEqual([]);
				const pages = await admin.listPages();
				const old = pages.find((p) => p.id === first);
				if (old) expect(old.name).toBe("Meeting #1 ü"); // never renamed into the other note
				if (dir !== "pull" && env.can.deletePage) expect(old).toBeUndefined();
				if (dir !== "pull" && env.can.createPage) expect(pages.some((p) => p.name === "Meeting ＃2 ü" || p.name === "Meeting #2 ü")).toBe(true);
				expect(await env.ctx.vault.read(env.v(b))).toBe(text);
				await settled(env);
			});
		});
	}
}

describe.each(Object.keys(CAN) as Role[])("as %s, vault root", (role) => scenarios(role, ""));
describe.each(["editor", "noupdate"] as Role[])("as %s, sync folder with a real-world name", (role) => scenarios(role, "Bóok Stack ＃1 & (ü)"));
