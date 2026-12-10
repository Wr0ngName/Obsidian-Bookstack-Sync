/**
 * Tags and properties against the real BookStack: page tags ⇄ the `tags` property, other
 * properties never sent and never lost, exact BookStack tags round-trip, legacy migration.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashText, remoteContentHash } from "../../src/core/content";
import { changes, Ctx, makeClient, makeCtx, seedRemote, waitForBookStack, wipeBookStack } from "../support/harness";

const admin = makeClient();
let ctx: Ctx;
let seed: Awaited<ReturnType<typeof seedRemote>>;
const INTRO = "Shelf/Book A/Intro.md";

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

const remote = (id = seed.p1.id) => admin.getPageContent(id);
const sortTags = (t: { name: string; value: string }[]) => [...t].sort((a, b) => a.name.localeCompare(b.name) || a.value.localeCompare(b.value));

describe("tags ⇄ the tags property", () => {
	it("BookStack tags with spaces, values, dots and accents: valid Obsidian tags, exact in BookStack forever", async () => {
		const tags = [
			{ name: "getting started", value: "" },
			{ name: "status", value: "in progress" },
			{ name: "version", value: "v1.2" },
			{ name: "Thème", value: "été 2026" },
		];
		await admin.updatePage(seed.p1.id, { markdown: "Body", tags });
		await ctx.sync();
		expect(await ctx.vault.read(INTRO)).toBe(
			"---\ntags:\n  - getting_started\n  - status/in_progress\n  - version/v1_2\n  - Thème/été_2026\n---\nBody\n",
		);
		// edit the text only: the tags go back exactly as BookStack had them
		await ctx.vault.put(INTRO, (await ctx.vault.read(INTRO)).replace("Body", "Body edited"));
		expect((await ctx.sync()).pushed).toBe(1);
		const rc = await remote();
		expect(rc.markdown).toBe("Body edited");
		expect(sortTags(rc.tags)).toEqual(sortTags(tags));
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("tags added or removed on either side follow; other properties never move", async () => {
		await ctx.vault.put(INTRO, "---\naliases: [Start here]\ntags:\n  - topic/getting_started\n  - added_here\ncssclasses: wide\n---\nBody\n");
		await ctx.sync();
		expect(sortTags((await remote()).tags)).toEqual([
			{ name: "added_here", value: "" }, // typed in Obsidian: exactly as typed
			{ name: "topic", value: "getting started" }, // from BookStack: exact
		]);
		expect((await remote()).markdown).toBe("Body"); // the properties never reach BookStack

		await admin.updatePage(seed.p1.id, { markdown: "Body", tags: [{ name: "added_here", value: "" }, { name: "from BookStack", value: "" }] });
		await ctx.sync();
		expect(await ctx.vault.read(INTRO)).toBe(
			"---\naliases: [Start here]\ntags:\n  - added_here\n  - from_BookStack\ncssclasses: wide\n---\nBody\n",
		);

		await admin.updatePage(seed.p1.id, { markdown: "Body", tags: [] });
		await ctx.sync();
		expect(await ctx.vault.read(INTRO)).toBe("---\naliases: [Start here]\ncssclasses: wide\n---\nBody\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("editing only other properties sends nothing, and a BookStack edit is then pulled without a conflict", async () => {
		const rev = (await admin.getPage(seed.p1.id)).revision_count;
		const text = await ctx.vault.read(INTRO);
		await ctx.vault.put(INTRO, text.replace("---\ntags:", "---\naliases: [Hi]\ntags:"));
		const r = await ctx.sync();
		expect(r.pushed).toBe(0);
		expect((await admin.getPage(seed.p1.id)).revision_count).toBe(rev);

		await admin.updatePage(seed.p1.id, { markdown: "Edited in BookStack" });
		const r2 = await ctx.sync();
		expect(ctx.conflicts).toEqual([]);
		expect(r2.pulled).toBe(1);
		expect(await ctx.vault.read(INTRO)).toBe("---\naliases: [Hi]\ntags:\n  - topic/getting_started\n---\nEdited in BookStack\n");
	});

	it("tags written inline are not repeated in the properties", async () => {
		await admin.updatePage(seed.p1.id, { markdown: "Body with #idea inside", tags: [{ name: "idea", value: "" }, { name: "other", value: "" }] });
		await ctx.sync();
		expect(await ctx.vault.read(INTRO)).toBe("---\ntags:\n  - other\n---\nBody with #idea inside\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("a new note's properties and tags", async () => {
		await ctx.vault.put("Shelf/Book A/New.md", "---\ntitle: Not sent\ntags: [a, b/c]\n---\n# New\n\ntext #inline\n");
		await ctx.sync();
		const page = (await admin.listPages()).find((p) => p.name === "New")!;
		const rc = await remote(page.id);
		expect(rc.markdown).toBe("# New\n\ntext #inline");
		expect(sortTags(rc.tags)).toEqual([
			{ name: "a", value: "" },
			{ name: "b", value: "c" },
			{ name: "inline", value: "" },
		]);
		expect(changes(await ctx.sync())).toBe(0);
	});
});

describe("notes synced by earlier versions", () => {
	/** what an earlier version left: the Tags: line, no remembered names, no link records */
	async function legacy(text: string, path = INTRO) {
		await ctx.vault.put(path, text);
		const st = JSON.parse(ctx.saved!) as { entries: Record<string, unknown>[] };
		const e = st.entries.find((x) => x.path === path)!;
		e.hash = hashText(text);
		delete e.mtime;
		delete e.tagNames;
		delete e.vhash;
		delete e.links;
		delete e.linkDeps;
		ctx.saved = JSON.stringify(st);
	}

	it("upgrading changes nothing: the Tags: line stays, BookStack is not touched", async () => {
		const text = "# Hello\n\nSome **text**.\n\nTags: #topic/getting_started\n";
		await legacy(text);
		const rev = (await admin.getPage(seed.p1.id)).revision_count;
		for (let i = 0; i < 2; i++) {
			const r = await ctx.sync();
			expect(r.errors).toEqual([]);
			expect(changes(r)).toBe(0);
		}
		expect(await ctx.vault.read(INTRO)).toBe(text);
		expect((await admin.getPage(seed.p1.id)).revision_count).toBe(rev);
	});

	it("a BookStack edit is pulled in the note's own format (the Tags: line), not converted", async () => {
		await legacy("# Hello\n\nSome **text**.\n\nTags: #topic/getting_started\n");
		await admin.updatePage(seed.p1.id, {
			markdown: "Edited in BookStack",
			tags: [
				{ name: "topic", value: "getting started" },
				{ name: "new one", value: "" },
			],
		});
		await ctx.sync();
		expect(await ctx.vault.read(INTRO)).toBe("Edited in BookStack\n\nTags: #topic/getting_started #new_one\n");
		expect(changes(await ctx.sync())).toBe(0);
	});

	it("upgrading does not rewrite pages an earlier version pushed with plain [[links]]", async () => {
		// an earlier version sent [[links]] as text: the page and the note both have them
		await ctx.vault.put(`Shelf/Book A/Linker.md`, "See [[Details]].\n");
		await ctx.sync();
		const linker = (await admin.listPages()).find((p) => p.name === "Linker")!;
		await admin.updatePage(linker.id, { markdown: "See [[Details]]." });
		const st = JSON.parse(ctx.saved!) as { entries: Record<string, unknown>[] };
		const e = st.entries.find((x) => x.path === "Shelf/Book A/Linker.md")!;
		const page = await admin.getPage(linker.id);
		e.rev = `${page.updated_at}#${page.revision_count}`;
		e.rhash = remoteContentHash("See [[Details]].", []);
		delete e.links;
		delete e.linkDeps;
		delete e.vhash;
		ctx.saved = JSON.stringify(st);
		const rev = page.revision_count;
		const r = await ctx.sync();
		expect(changes(r)).toBe(0);
		expect((await admin.getPage(linker.id)).revision_count).toBe(rev);
		expect((await admin.getPageContent(linker.id)).markdown).toBe("See [[Details]]."); // converted only when the note is next edited
	});

	it("an edit before the names are known keeps BookStack's exact tags (getting started, not getting_started)", async () => {
		await legacy("# Hello\n\nSome **text**.\n\nTags: #topic/getting_started\n");
		await ctx.vault.put(INTRO, "# Hello edited\n\nTags: #topic/getting_started\n");
		await ctx.sync();
		const rc = await remote();
		expect(rc.markdown).toBe("# Hello edited");
		expect(rc.tags).toEqual([{ name: "topic", value: "getting started" }]);
	});
});
