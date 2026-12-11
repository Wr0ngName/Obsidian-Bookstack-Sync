import { describe, expect, it } from "vitest";
import {
	anchorOf,
	findNoteLinks,
	headingOf,
	linksToLocal,
	linksToRemote,
	pageHeadings,
	ToLocalContext,
	ToRemoteContext,
} from "../../src/core/links";
import { fixMarkdownLinkPercent } from "../../src/core/vault";
import { findAssetRefs } from "../../src/core/assets";

// real HTML stored by BookStack v26 for these headings (paragraph "Setup steps" takes the first id)
const TARGET_MD = [
	"# Intro",
	"",
	"Setup steps",
	"",
	"## Setup steps",
	"",
	"x",
	"",
	"## Setup steps",
	"",
	"## Héllo Wörld & Co: a very long heading here",
	"",
	"### **Bold** and `code` [link](https://x.y)",
	"",
	"## C# tips | pipes ^carets",
].join("\n");
const TARGET_HTML =
	'<h1 id="bkmrk-intro">Intro</h1>\n<p id="bkmrk-setup-steps">Setup steps</p>\n<h2 id="bkmrk-setup-steps-1">Setup steps</h2>\n<p id="bkmrk-x">x</p>\n<h2 id="bkmrk-setup-steps-2">Setup steps</h2>\n<h2 id="bkmrk-h%C3%A9llo-w%C3%B6rld-%26-co%3A-a-">Héllo Wörld &amp; Co: a very long heading here</h2>\n<h3 id="bkmrk-bold-and-code-link"><strong>Bold</strong> and <code>code</code> <a href="https://x.y">link</a></h3>\n<h2 id="bkmrk-c%23-tips-%7C-pipes-%5Ecar">C# tips | pipes ^carets</h2>\n';
const HEADINGS = pageHeadings(TARGET_HTML, TARGET_MD);
const BASE = "https://docs.example.com";

const notes: Record<string, { path: string; id: number | null }> = {
	Target: { path: "Shelf/Book/Target.md", id: 7 },
	"Shelf/Book/Target": { path: "Shelf/Book/Target.md", id: 7 },
	"Target.md": { path: "Shelf/Book/Target.md", id: 7 },
	"Other note": { path: "Shelf/Book/Other note.md", id: 8 },
	"Other%20note.md": { path: "Shelf/Book/Other note.md", id: 8 },
	"Other note.md": { path: "Shelf/Book/Other note.md", id: 8 },
	"Release v1.2": { path: "Shelf/Book/Release v1.2.md", id: 9 },
	Unsynced: { path: "Elsewhere/Unsynced.md", id: null },
};

function remoteCtx(own: string | null = null): ToRemoteContext {
	return {
		base: BASE,
		resolve: async (lp) => notes[lp] ?? null,
		headings: async (id) => (id === 7 ? HEADINGS : []),
		ownHeadings: async () => (own === null ? null : pageHeadings(own)),
	};
}

const toRemote = async (body: string, own: string | null = null) => (await linksToRemote(body, remoteCtx(own))).markdown;

describe("finding note links", () => {
	it("every Obsidian link syntax, outside code only", () => {
		const body = [
			"[[Target]] [[Target|alias]] [[Target#Setup steps]] [[Target#Intro#Setup steps|a]] [[Target#^blk]]",
			"![[Target]] ![[Target#Intro]] [[#Local heading]] [label](Target.md) [l](<Other note.md#Intro>)",
			"| [[Target\\|in a table]] |",
			"`[[Not a link]]` and https://x.y [ext](https://x.y/a.md)",
			"```",
			"[[Not either]]",
			"```",
		].join("\n");
		const links = findNoteLinks(body).map((l) => [l.embed ? "!" : "", l.form, l.linkpath, l.heading, l.block, l.alias]);
		expect(links).toEqual([
			["", "wiki", "Target", null, null, null],
			["", "wiki", "Target", null, null, "alias"],
			["", "wiki", "Target", "Setup steps", null, null],
			["", "wiki", "Target", "Setup steps", null, "a"],
			["", "wiki", "Target", null, "blk", null],
			["!", "wiki", "Target", null, null, null],
			["!", "wiki", "Target", "Intro", null, null],
			["", "wiki", "", "Local heading", null, null],
			["", "md", "Target.md", null, null, "label"],
			["", "md", "Other note.md", "Intro", null, "l"],
			["", "wiki", "Target", null, null, "in a table"],
		]);
	});

	it('names with "]" (Obsidian writes [[…/Café [beta]/Notes [draft]|x]]): one link each, ending at the last "]]"', () => {
		const body = "See [[bookstack/S/Café [beta]/Notes [draft]|the page]], [[Notes [draft]]] and [[A]] [[B]].";
		expect(findNoteLinks(body).map((l) => [l.linkpath, l.alias])).toEqual([
			["bookstack/S/Café [beta]/Notes [draft]", "the page"],
			["Notes [draft]", null],
			["A", null],
			["B", null],
		]);
	});
});

describe("links Obsidian writes", () => {
	it("markdown links with parentheses in the path, as Obsidian writes them (unencoded, balanced)", () => {
		const body = "See [the page](bookstack/S/Ch.%20＃1%20&%20more%20(0)/Q&A%20＃2.md) and [h](a%20(b)/c.md#Heading%20(1)).";
		expect(findNoteLinks(body).map((l) => [l.linkpath, l.heading, l.alias])).toEqual([
			["bookstack/S/Ch. ＃1 & more (0)/Q&A ＃2.md", null, "the page"],
			["a (b)/c.md", "Heading (1)", "h"],
		]);
		expect(findAssetRefs("![x](Tools%20(old)/a.png)").map((r) => r.linkpath)).toEqual(["Tools (old)/a.png"]);
	});

	it('a literal "%" becomes "%25" in markdown links (Obsidian writes "50%%20Done" and cannot follow it)', () => {
		expect(fixMarkdownLinkPercent("[x](bookstack/50%%20Done/Page.md)")).toBe("[x](bookstack/50%25%20Done/Page.md)");
		expect(fixMarkdownLinkPercent("[x](a%20b/c.md#Heading%20100%)")).toBe("[x](a%20b/c.md#Heading%20100%25)");
		expect(fixMarkdownLinkPercent("[[50% Done/Page|x]]")).toBe("[[50% Done/Page|x]]"); // wikilinks: "%" is fine
		expect(fixMarkdownLinkPercent("[x](Plain%20name.md)")).toBe("[x](Plain%20name.md)");
	});
});

describe("headings and BookStack anchors", () => {
	it("anchors are BookStack's own (duplicates, paragraphs taking an id first, long, accents, symbols)", () => {
		expect(anchorOf(HEADINGS, "Intro")).toBe("bkmrk-intro");
		expect(anchorOf(HEADINGS, "Setup steps")).toBe("bkmrk-setup-steps-1"); // not the paragraph's
		expect(anchorOf(HEADINGS, "setup STEPS")).toBe("bkmrk-setup-steps-1");
		expect(anchorOf(HEADINGS, "Héllo Wörld & Co a very long heading here")).toBe("bkmrk-h%C3%A9llo-w%C3%B6rld-%26-co%3A-a-");
		expect(anchorOf(HEADINGS, "Bold and code link")).toBe("bkmrk-bold-and-code-link"); // as shown
		expect(anchorOf(HEADINGS, "**Bold** and `code` [link](https://x.y)")).toBe("bkmrk-bold-and-code-link"); // as written
		expect(anchorOf(HEADINGS, "C tips pipes carets")).toBe("bkmrk-c%23-tips-%7C-pipes-%5Ecar");
		expect(anchorOf(HEADINGS, "No such heading")).toBeNull();
		expect(headingOf(HEADINGS, "bkmrk-h%C3%A9llo-w%C3%B6rld-%26-co%3A-a-")).toBe("Héllo Wörld & Co: a very long heading here");
		expect(headingOf(HEADINGS, "bkmrk-héllo-wörld-&-co:-a-")).toBe("Héllo Wörld & Co: a very long heading here"); // decoded
	});
});

describe("to BookStack", () => {
	it("links to synced notes become permanent links; labels like Obsidian shows them", async () => {
		expect(await toRemote("See [[Target]].")).toBe(`See [Target](${BASE}/link/7).`);
		expect(await toRemote("[[Target|the target]]")).toBe(`[the target](${BASE}/link/7)`);
		expect(await toRemote("[[Shelf/Book/Target]]")).toBe(`[Shelf/Book/Target](${BASE}/link/7)`); // as Obsidian shows it
		expect(await toRemote("[[Target#Setup steps]]")).toBe(`[Target > Setup steps](${BASE}/link/7#bkmrk-setup-steps-1)`);
		expect(await toRemote("[[Target#No such]]")).toBe(`[Target > No such](${BASE}/link/7)`); // still the right page
		expect(await toRemote("[[Target#^blk]]")).toBe(`[Target](${BASE}/link/7)`); // no blocks in BookStack
		expect(await toRemote("[label](Target.md) [x](Other%20note.md)")).toBe(`[label](${BASE}/link/7) [x](${BASE}/link/8)`);
		expect(await toRemote("[a \\[b\\] c](Target.md)")).toBe(`[a \\[b\\] c](${BASE}/link/7)`); // brackets stay escaped
		expect(await toRemote("[[Release v1.2]]")).toBe(`[Release v1.2](${BASE}/link/9)`); // a dot is not an extension
	});

	it("embeds of whole notes become page includes; sections become links", async () => {
		expect(await toRemote("![[Target]]")).toBe("{{@7}}");
		expect(await toRemote("![[Target#Intro]]")).toBe(`[Target > Intro](${BASE}/link/7#bkmrk-intro)`);
	});

	it("headings of the same note use the page's own anchors", async () => {
		expect(await toRemote("[[#Setup steps]] [x](#Intro)", TARGET_HTML)).toBe("[Setup steps](#bkmrk-setup-steps-1) [x](#bkmrk-intro)");
		expect(await toRemote("[[#Setup steps]]", null)).toBe("[[#Setup steps]]"); // page not created yet
	});

	it("anything not synced stays exactly as written; code is never touched", async () => {
		for (const body of ["[[Unsynced]]", "[[Missing note]]", "![[Unsynced]]", "[a](Missing.md)", "`[[Target]]`", "```\n[[Target]]\n```"]) {
			expect(await toRemote(body)).toBe(body);
		}
	});

	it("a link written in BookStack's editor keeps its exact text when the note is pushed", async () => {
		const records = [
			{ local: "[[Target|see]]", remote: "[see](http://localhost:6875/books/book/page/target)" },
			{ local: "[[Target]]", remote: "[Target](/link/7)" },
		];
		const r = await linksToRemote("[[Target|see]] and [[Target]] and [[Target]]", { ...remoteCtx(), records });
		expect(r.markdown).toBe(`[see](http://localhost:6875/books/book/page/target) and [Target](/link/7) and [Target](${BASE}/link/7)`);
		// not synced any more: back to as written, whatever it was before
		const gone = await linksToRemote("[[Unsynced]]", { ...remoteCtx(), records: [{ local: "[[Unsynced]]", remote: "[x](/link/1)" }] });
		expect(gone.markdown).toBe("[[Unsynced]]");
	});

	it("two links that look the same in BookStack each come back as they were written", async () => {
		const local = "[[Target]] then [[Shelf/Book/Target]] then [x](Target.md) then [x](Target.md)";
		const r = await linksToRemote(local, remoteCtx());
		expect(await toLocal(r.markdown, r.records)).toBe(local);
	});

	it("records each conversion and what each link resolved to", async () => {
		const r = await linksToRemote("[[Target]] [[Unsynced]] [[Missing]] [[Target]]", remoteCtx());
		expect(r.records).toEqual([
			{ local: "[[Target]]", remote: `[Target](${BASE}/link/7)` },
			{ local: "[[Target]]", remote: `[Target](${BASE}/link/7)` },
		]);
		expect(r.deps).toEqual([
			{ linkpath: "Target", path: "Shelf/Book/Target.md", id: 7 },
			{ linkpath: "Unsynced", path: "Elsewhere/Unsynced.md", id: null },
			{ linkpath: "Missing", path: null, id: null },
			{ linkpath: "Target", path: "Shelf/Book/Target.md", id: 7 },
		]);
	});
});

function localCtx(records?: { local: string; remote: string }[]): ToLocalContext {
	const paths: Record<number, string> = { 7: "Shelf/Book/Target.md", 8: "Shelf/Book/Other note.md", 10: "Shelf/Book/C# tips.md" };
	return {
		bases: [BASE, "http://localhost:6875"],
		selfId: 7,
		records,
		pathOf: (id) => paths[id] ?? null,
		idOfSlug: (book, page) => (book === "book" && page === "target" ? 7 : null),
		headings: async (id) => (id === 7 ? HEADINGS : []),
		selfPath: paths[7],
		// Obsidian's defaults: wikilinks with the shortest name; markdown links for names a wikilink can't hold
		link: async (path, subpath, alias) => {
			const name = path.replace(/\.md$/, "").split("/").pop()!;
			if (/[#|^[\]]/.test(name)) return `[${alias || name}](<${name}.md${subpath}>)`;
			return `[[${name}${subpath}${alias ? `|${alias}` : ""}]]`;
		},
	};
}
const toLocal = async (md: string, records?: { local: string; remote: string }[]) => (await linksToLocal(md, localCtx(records))).markdown;

describe("to Obsidian", () => {
	it("what we sent comes back exactly as it was written", async () => {
		const local = "A [[Target|alias]], B [label](Target.md), C ![[Target]], D [[Shelf/Book/Target#Setup steps]].";
		const r = await linksToRemote(local, remoteCtx());
		expect(await toLocal(r.markdown, r.records)).toBe(local);
	});

	it("links written in BookStack to synced pages become [[links]] (any form of BookStack URL)", async () => {
		expect(await toLocal(`[Target](${BASE}/link/7)`)).toBe("[[Target]]");
		expect(await toLocal(`[the page](${BASE}/link/7)`)).toBe("[[Target|the page]]");
		expect(await toLocal("[Target](/link/7)")).toBe("[[Target]]");
		expect(await toLocal("[Target](http://localhost:6875/books/book/page/target)")).toBe("[[Target]]");
		expect(await toLocal(`[Target > Setup steps](${BASE}/link/7#bkmrk-setup-steps-1)`)).toBe("[[Target#Setup steps]]");
		expect(await toLocal(`[x](${BASE}/link/7#bkmrk-setup-steps-2)`)).toBe("[[Target#Setup steps|x]]");
		expect(await toLocal("{{@7}}")).toBe("![[Target]]");
		expect(await toLocal("[up](#bkmrk-intro)")).toBe("[[Target#Intro|up]]"); // this page's own heading
		expect(await toLocal("[Intro](#bkmrk-intro)")).toBe("[[Target#Intro]]");
		expect(await toLocal("[C](/link/10)")).toBe("[C# tips](<C# tips.md>)".replace("[C# tips]", "[C]")); // # can't be in a [[link]]
		expect(await toLocal(`[x](${BASE}/link/7#bkmrk-h%C3%A9llo-w%C3%B6rld-%26-co%3A-a-)`)).toBe(
			"[[Target#Héllo Wörld & Co a very long heading here|x]]", // ":" can't be in a heading link
		);
	});

	it("pages that are not synced, other sites, images and code are left alone", async () => {
		const r = await linksToLocal(
			"[x](/link/99) {{@99}} [y](https://other.site/link/7) ![img](/link/7) `[z](/link/7)`",
			localCtx(),
		);
		expect(r.markdown).toBe("[x](/link/99) {{@99}} [y](https://other.site/link/7) ![img](/link/7) `[z](/link/7)`");
		expect(r.unresolved).toEqual([99]);
	});
});
