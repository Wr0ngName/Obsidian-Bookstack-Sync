/**
 * Regression tests for the parsing findings of the 1.1 code review: each one is a note a user
 * can really write, that was read or converted wrongly.
 */
import { describe, expect, it } from "vitest";
import { findAssetRefs, findRemoteAssetRefs, toLocalMarkdown, toRemoteMarkdown, type AssetRecord } from "../../src/core/assets";
import { inlineTags, parseNote, renderNote, rememberTags, sameContent, toApiTags } from "../../src/core/content";
import { linksToLocal, linksToRemote, type ToRemoteContext } from "../../src/core/links";
import { maskCode } from "../../src/core/markdown";
import { sanitizeName } from "../../src/core/names";

const names = (s: string) => inlineTags(s).map((t) => t.name);

describe("tags", () => {
	it("[[#Heading]] and [[Note|#x]] are links, not tags; a tag next to a link still is one", () => {
		expect(names("See [[#Setup]] and [[Note#Part|#alias]] [[Other]] #real")).toEqual(["real"]);
		expect(names("[#bracketed] text")).toEqual(["bracketed"]); // "[" before "#" still makes a tag
		// right after a link, "#" starts a tag in Obsidian (verified in tags.e2e.ts)
		expect(names("[[Intro]]#afterlink [x](Intro.md)#aftermd")).toEqual(["afterlink", "aftermd"]);
	});

	it("code never holds tags; right after a code span, '#' starts one (as in Obsidian)", () => {
		expect(names("`#incode`#aftercode #yes")).toEqual(["aftercode", "yes"]);
		expect(names("``a ` b`` #after")).toEqual(["after"]); // double-backtick code with a backtick inside
		expect(names("```\n#incode\n```\n#out")).toEqual(["out"]);
		expect(names("  ```js\n#indented\n  ```\n#out")).toEqual(["out"]); // fence inside a list
		expect(names("```\n#unclosed\n#tags")).toEqual([]); // unclosed fence: code to the end
	});

	it("tags named like object properties (#constructor, #__proto__, #toString) are tags like any other", () => {
		const remembered = rememberTags([{ name: "Constructor", value: "" }]);
		expect(toApiTags(["constructor", "__proto__", "toString"], remembered)).toEqual([
			{ name: "Constructor", value: "" },
			{ name: "__proto__", value: "" },
			{ name: "toString", value: "" },
		]);
		// remembered under the key "__proto__" (an object would take it as its prototype and lose it)
		expect(toApiTags(["__proto__"], rememberTags([{ name: "__PROTO__", value: "" }]))).toEqual([{ name: "__PROTO__", value: "" }]);
		// remembered names come back from the saved sync data (JSON) the same way
		const saved = JSON.parse(JSON.stringify(rememberTags([{ name: "__PROTO__", value: "" }]))) as ReturnType<typeof rememberTags>;
		expect(toApiTags(["__proto__"], saved)).toEqual([{ name: "__PROTO__", value: "" }]);
		expect(toApiTags(["hasOwnProperty"], {})).toEqual([{ name: "hasOwnProperty", value: "" }]);
	});

	it('a last line "Tags:" with no tag is the user\'s text', () => {
		const n = parseNote("Some text\n\nTags:");
		expect(n.body).toBe("Some text\n\nTags:");
		expect(n.legacyFooter).toBe(false);
	});

	it('a quoted tags property ("a, b", \'x\') is read as its tags', () => {
		expect(parseNote('---\ntags: "alpha, beta"\n---\ntext').propertyTags).toEqual(["alpha", "beta"]);
		expect(parseNote("---\ntags: 'solo'\n---\ntext").propertyTags).toEqual(["solo"]);
		expect(parseNote("---\ntags: plain other\n---\ntext").propertyTags).toEqual(["plain", "other"]);
		expect(parseNote("---\ntags: null\n---\ntext").propertyTags).toEqual([]); // YAML "no value"
		expect(parseNote("---\ntags: ~\n---\ntext").propertyTags).toEqual([]);
	});
});

describe("pages that start like properties", () => {
	const page = "---\ntitle: not a property\n---\nThe rest of the page.";

	it("a BookStack page starting with ---…--- stays text in the note, and round-trips", () => {
		const note = renderNote(page, []);
		expect(note).toBe("---\n---\n" + page + "\n");
		expect(parseNote(note).body).toBe(page);
		expect(sameContent(note, page, [])).toBe(true);
		// pulled again: the note does not change
		expect(renderNote(page, [], parseNote(note).prefix)).toBe(note);
	});

	it("with tags or properties of its own, the note needs nothing more", () => {
		const note = renderNote(page, [{ name: "t", value: "" }]);
		expect(note).toBe("---\ntags:\n  - t\n---\n" + page + "\n");
		expect(parseNote(note).body).toBe(page);
	});

	it("an older note with a Tags: line keeps its text too", () => {
		const note = renderNote(page, [{ name: "t", value: "" }], "", true);
		expect(parseNote(note).body).toBe(page);
	});
});

describe("files", () => {
	it('"\\|" in a table: ![[image.png\\|300]] is the image', () => {
		expect(findAssetRefs("| ![[diagram.png\\|300]] |").map((r) => r.linkpath)).toEqual(["diagram.png"]);
	});

	it("escaped brackets in an image's text do not hide it", () => {
		expect(findAssetRefs("![a \\[b\\] c](pics/x.png)").map((r) => [r.linkpath, r.label])).toEqual([["pics/x.png", "a [b] c"]]);
	});

	it("a BookStack URL with parentheses is read whole", () => {
		const url = "https://bs/uploads/images/gallery/2024-09/photo (1).png";
		const enc = "https://bs/uploads/images/gallery/2024-09/photo_(1).png";
		expect(findRemoteAssetRefs(`![p](${enc})`).map((r) => r.url)).toEqual([enc]);
		expect(findRemoteAssetRefs(`![p](<${url}>)`).map((r) => r.url)).toEqual([url]);
	});

	it("URLs written inside code are never rewritten to local links", () => {
		const url = "https://bs/uploads/images/gallery/2024-09/radar.png";
		const rec: AssetRecord = { path: "radar.png", kind: "image", id: 1, url, token: "![[radar.png]]", hash: "h" };
		const md = `![r](${url})\n\n\`![r](${url})\`\n\n\`\`\`\n![r](${url})\n\`\`\``;
		expect(toLocalMarkdown(md, [rec])).toBe(`![[radar.png]]\n\n\`![r](${url})\`\n\n\`\`\`\n![r](${url})\n\`\`\``);
	});

	it("local tokens inside code are never rewritten to BookStack URLs", () => {
		const reps = new Map([["![[radar.png]]", "![radar.png](https://bs/x.png)"]]);
		expect(toRemoteMarkdown("![[radar.png]] `![[radar.png]]`", reps)).toBe("![radar.png](https://bs/x.png) `![[radar.png]]`");
	});
});

describe("note links", () => {
	const ctx = (id: number, records: { local: string; remote: string }[]): ToRemoteContext => ({
		base: "https://bs",
		resolve: async () => ({ path: "Target.md", id }),
		headings: async () => [],
		ownHeadings: async () => null,
		records,
		idOfSlug: (book, page) => (book === "b" && page === "old-target" ? 5 : null),
	});

	it("a link kept from the last sync is reused only while it goes to the same page", async () => {
		expect((await linksToRemote("[[Target]]", ctx(7, [{ local: "[[Target]]", remote: "[T](/link/7)" }]))).markdown).toBe("[T](/link/7)");
		// the note "Target" is now another page (the old one was deleted, a new one created)
		expect((await linksToRemote("[[Target]]", ctx(9, [{ local: "[[Target]]", remote: "[T](/link/7)" }]))).markdown).toBe(
			"[Target](https://bs/link/9)",
		);
		expect((await linksToRemote("![[Target]]", ctx(9, [{ local: "![[Target]]", remote: "{{@7}}" }]))).markdown).toBe("{{@9}}");
		const slug = [{ local: "[[Target]]", remote: "[T](https://bs/books/b/page/old-target)" }];
		expect((await linksToRemote("[[Target]]", ctx(5, slug))).markdown).toBe("[T](https://bs/books/b/page/old-target)");
		expect((await linksToRemote("[[Target]]", ctx(9, slug))).markdown).toBe("[Target](https://bs/link/9)");
	});

	it("text written inside code in BookStack is never converted back, even if it matches a link we sent", async () => {
		const r = await linksToLocal("[T](/link/7) `[T](/link/7)`", {
			bases: ["https://bs"],
			selfId: 1,
			records: [{ local: "[[Target]]", remote: "[T](/link/7)" }],
			pathOf: () => "Target.md",
			idOfSlug: () => null,
			headings: async () => [],
			link: async () => "[[Target]]",
			selfPath: "Self.md",
		});
		expect(r.markdown).toBe("[[Target]] `[T](/link/7)`");
	});
});

describe("names", () => {
	it("names Windows reserves for devices get a '_' (CON.md cannot exist there)", () => {
		expect(["CON", "aux", "Nul.backup", "COM1", "lpt9", "Console", "conference"].map(sanitizeName)).toEqual([
			"CON_",
			"aux_",
			"Nul_.backup",
			"COM1_",
			"lpt9_",
			"Console",
			"conference",
		]);
	});
	it("a long name cut at 200 characters never ends with a dot (Windows would drop it)", () => {
		const n = sanitizeName("a".repeat(199) + ".b");
		expect(n.endsWith(".")).toBe(false);
		expect(n).toBe("a".repeat(199));
	});
});

describe("masking code", () => {
	it("keeps offsets and line breaks", () => {
		const t = "a `b` c\n```\nx\n```\nd";
		const m = maskCode(t);
		expect(m.length).toBe(t.length);
		expect(m.split("\n").length).toBe(t.split("\n").length);
		expect(m).toBe("a     c\n   \n \n   \nd");
	});
	it("a fence closes only with the same kind, at least as long", () => {
		expect(maskCode("````\n```\nstill code\n````\nout")).toBe("    \n   \n          \n    \nout");
		expect(maskCode("~~~\n```\n~~~\nout")).toBe("   \n   \n   \nout");
	});
});
