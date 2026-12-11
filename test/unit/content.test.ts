import { describe, expect, it } from "vitest";
import {
	decodeTag,
	encodeTag,
	hashText,
	inlineTags,
	migrateLegacyFooter,
	normalizeText,
	noteIdOf,
	noteTags,
	parseNote,
	rememberTags,
	remoteContentHash,
	renderNote,
	sameContent,
	tagText,
	visibleHash,
	withNoteId,
} from "../../src/core/content";
import { basename, dirname, legacySanitizeName, rebase, remoteNameOf, sanitizeName, stripMd, uniquePath } from "../../src/core/names";

const tag = (name: string, value = "") => ({ name, value });

describe("normalizeText", () => {
	it("unifies line endings, strips BOM and trailing whitespace", () => {
		expect(normalizeText("\uFEFFa\r\nb\rc\n\n  \n")).toBe("a\nb\nc");
	});
});

describe("tag spelling", () => {
	it("BookStack tags become valid Obsidian tags", () => {
		expect(tagText(tag("status", "in progress"))).toBe("status/in_progress");
		expect(tagText(tag("getting started"))).toBe("getting_started");
		expect(tagText(tag("v1.2: draft!"))).toBe("v1_2__draft_");
		expect(tagText(tag("a/b", "c/d"))).toBe("a_b/c/d"); // "/" separates name and value
		expect(tagText(tag("Été", "naïve"))).toBe("Été/naïve");
		expect(encodeTag(tag("x"))).toBe("#x");
	});

	it("tags typed in Obsidian go to BookStack as typed; legacy decoding only on request", () => {
		expect(decodeTag("#snake_case")).toEqual(tag("snake_case"));
		expect(decodeTag("#a/b/c")).toEqual(tag("a", "b/c"));
		expect(decodeTag("#status/in_progress", true)).toEqual(tag("status", "in progress"));
		expect(decodeTag("#")).toBeNull();
	});

	it("remembered exact names win over the generic decoding, case-insensitively", () => {
		const names = rememberTags([tag("getting started", "v1.2"), tag("Topic")]);
		const note = parseNote("---\ntags:\n  - getting_started/v1_2\n  - topic\n  - snake_case\n---\nBody");
		expect(noteTags(note, names)).toEqual([tag("getting started", "v1.2"), tag("Topic"), tag("snake_case")]);
	});
});

describe("inline tags", () => {
	it("finds inline tags but not headings, numbers, code, anchors in words or link targets", () => {
		const body = [
			"# Heading",
			"text #idea and #multi/level, (#paren)",
			"issue #123 and color#fff",
			"`#inline_code`",
			"see [setup](#bkmrk-setup) and [x](https://h/a#frag)",
			"```",
			"#in_fence",
			"```",
		].join("\n");
		// "(#paren)" is not a tag for Obsidian (its own parser, see test/e2e/specs/tags.e2e.ts)
		expect(inlineTags(body).map(encodeTag)).toEqual(["#idea", "#multi/level"]);
	});

	it("follows Obsidian: after formatting marks yes, after other punctuation no; emoji; not in HTML comments", () => {
		const body =
			"**#bold** _#italic_ __#strong__ #under_score ==#high== ~~#strike~~ #🚀rocket [#inbracket] (#paren) {#brace} ,#comma #trail/ <!-- #hidden --> %% #shown %%";
		expect(inlineTags(body).map(encodeTag)).toEqual([
			"#bold",
			"#italic",
			"#strong",
			"#under_score",
			"#high",
			"#strike",
			"#🚀rocket",
			"#inbracket",
			"#trail",
			"#shown",
		]);
	});
});

describe("frontmatter (properties)", () => {
	it("never goes to BookStack; its tags property does, in every YAML form", () => {
		for (const fm of [
			"tags:\n  - a\n  - b/c",
			"tags:\n- a\n- b/c",
			"tags: [a, b/c]",
			'tags: ["a", "#b/c"]',
			"tags: a, b/c",
			"tags: a b/c",
			"tag: [a, b/c]",
			"tags:\n  - a # comment\n  - 'b/c'",
		]) {
			const n = parseNote(`---\naliases: [x]\n${fm}\ncssclasses: wide\n---\nBody text`);
			expect(n.body, fm).toBe("Body text");
			expect(n.propertyTags, fm).toEqual(["a", "b/c"]);
			expect(n.tags, fm).toEqual([tag("a"), tag("b", "c")]);
		}
	});

	it("empty, missing, unclosed and non-leading frontmatter", () => {
		expect(parseNote("---\n---\nBody").body).toBe("Body");
		expect(parseNote("---\ntags:\n---\nBody").tags).toEqual([]);
		expect(parseNote("---\ntitle: x\nBody without closing").body).toBe("---\ntitle: x\nBody without closing");
		expect(parseNote("Intro\n---\ntags: [a]\n---").tags).toEqual([]); // a thematic break, not properties
		expect(parseNote("\uFEFF---\r\ntags: [a]\r\n---\r\nBody").body).toBe("Body");
	});

	it("pulling keeps the note's own properties untouched and only sets the tags property", () => {
		const prefix = "---\naliases: [x]\ntags:\n  - old\ncssclasses: wide\n---\n\n";
		expect(renderNote("New body", [tag("new one")], prefix)).toBe(
			"---\naliases: [x]\ntags:\n  - new_one\ncssclasses: wide\n---\n\nNew body\n",
		);
		// same tags (any order/case/quoting): the frontmatter text is not rewritten at all
		const typed = "---\ntags: [B, 'a']\n---\n";
		expect(renderNote("Body", [tag("a"), tag("b")], typed)).toBe("---\ntags: [B, 'a']\n---\nBody\n");
		// tags removed in BookStack: the property goes; properties that held only tags go entirely
		expect(renderNote("Body", [], "---\ntags: [a]\n---\n")).toBe("Body\n");
		expect(renderNote("Body", [], "---\nalias: x\ntags: [a]\n---\n")).toBe("---\nalias: x\n---\nBody\n");
		// no properties yet: created only when there are tags
		expect(renderNote("Body", [tag("t")])).toBe("---\ntags:\n  - t\n---\nBody\n");
		expect(renderNote("Body", [])).toBe("Body\n");
		expect(renderNote("", [])).toBe("");
	});

	it("tags already written inline are not repeated in the properties", () => {
		expect(renderNote("Body #x", [tag("x"), tag("y", "1 2")])).toBe("---\ntags:\n  - y/1_2\n---\nBody #x\n");
	});

	it("tags that are not plain words are quoted in YAML", () => {
		expect(renderNote("B", [tag("2024")])).toBe('---\ntags:\n  - "2024"\n---\nB\n');
		expect(parseNote(renderNote("B", [tag("2024")])).propertyTags).toEqual(["2024"]);
	});

	it("parse → render round-trip is byte-identical", () => {
		for (const text of [
			"Hello\n\n- a\n- b\n",
			"---\ntags:\n  - k/v\n---\nHello\n",
			"---\naliases:\n  - A\ntags: [k]\n---\n\n\nHello #inline\n",
		]) {
			const n = parseNote(text);
			const names = rememberTags(noteTags(n, undefined));
			expect(renderNote(n.body, noteTags(n, names), n.prefix)).toBe(text);
		}
	});
});

describe("legacy Tags: line", () => {
	it("is still read, then migrated into the tags property with nothing else changed", () => {
		const n = parseNote("Body #x\n\nTags: #y #z/v_w\n");
		expect(n.body).toBe("Body #x");
		expect(n.legacyFooter).toBe(true);
		expect(n.tagTokens).toEqual(["x", "y", "z/v_w"]);
		expect(migrateLegacyFooter("Body #x\n\nTags: #y #z/v_w\n")).toBe("---\ntags:\n  - y\n  - z/v_w\n---\nBody #x\n");
		expect(migrateLegacyFooter("---\nalias: a\n---\nBody\n\nTags: #y\n")).toBe("---\nalias: a\ntags:\n  - y\n---\nBody\n");
		expect(migrateLegacyFooter("No tags line\n")).toBeNull();
		// migration does not change what BookStack sees
		expect(visibleHash(migrateLegacyFooter("Body\n\nTags: #y\n")!)).toBe(visibleHash("Body\n\nTags: #y\n"));
	});

	it("a note still using the Tags: line gets pulled tags in that same format", () => {
		expect(renderNote("New body #x", [tag("x"), tag("getting started"), tag("k", "v")], "", true)).toBe(
			"New body #x\n\nTags: #getting_started #k/v\n",
		);
		// its properties are left exactly as they are; tags already there are not repeated
		expect(renderNote("Body", [tag("a"), tag("b")], "---\naliases: [z]\ntags: [a]\n---\n", true)).toBe(
			"---\naliases: [z]\ntags: [a]\n---\nBody\n\nTags: #b\n",
		);
		expect(renderNote("Body", [], "", true)).toBe("Body\n");
	});

	it("a non-final Tags: line is text", () => {
		expect(parseNote("Tags: #a\n\nmore text").body).toBe("Tags: #a\n\nmore text");
	});
});

describe("comparisons", () => {
	it("compares local and remote semantically, properties excluded", () => {
		expect(sameContent("---\ntags: [a]\n---\nBody\r\n", "Body", [tag("a")])).toBe(true);
		expect(sameContent("---\naliases: [z]\n---\nBody", "Body", [])).toBe(true);
		expect(sameContent("Body #a", "Body #a", [tag("a")])).toBe(true);
		expect(sameContent("Body", "Body", [tag("a")])).toBe(false);
		expect(sameContent("Body", "Body changed", [])).toBe(false);
		expect(sameContent("---\ntags: [A]\n---\nBody", "Body", [tag("a")])).toBe(true); // case-insensitive
		expect(sameContent("---\ntags: [getting_started]\n---\nB", "B", [tag("getting started")])).toBe(true);
		expect(sameContent("Body\n\nTags: #a", "Body", [tag("a")])).toBe(true); // legacy line
		// #inline_tag written in the text IS BookStack's "inline tag" (not a second tag)
		expect(sameContent("Body #inline_tag\n\nTags: #inline_tag", "Body #inline_tag", [tag("inline tag")])).toBe(true);
	});

	it("visible hash ignores every property except tags", () => {
		const base = "---\naliases: [a]\ntags: [t]\n---\nBody";
		expect(visibleHash(base)).toBe(visibleHash("---\naliases: [b]\ncssclasses: x\ntags: [T]\n---\nBody"));
		expect(visibleHash(base)).not.toBe(visibleHash("---\ntags: [u]\n---\nBody"));
		expect(visibleHash(base)).not.toBe(visibleHash("---\ntags: [t]\n---\nBody edited"));
	});

	it("page fingerprints are unchanged from earlier versions (existing installs stay in sync)", () => {
		expect(remoteContentHash("Body\n\nmore", [tag("getting started", "v1"), tag("x")])).toBe("1b53a68585c293:22");
		expect(remoteContentHash("", [])).toBe("1eae521ded7588:2");
		expect(hashText("a\nb")).toBe("1de594bc8e1ca1:3");
	});
});

describe("hashText", () => {
	it("is insensitive to line endings / trailing whitespace only", () => {
		expect(hashText("a\r\nb\n")).toBe(hashText("a\nb"));
		expect(hashText("a\nb")).not.toBe(hashText("a\nc"));
		expect(hashText("")).toBe(hashText("\n"));
	});
});

describe("names", () => {
	it("sanitizes like v1 and fixes Windows/Obsidian pitfalls", () => {
		expect(sanitizeName('a/b\\c:d*e?f"g<h>i|j')).toBe("a_b_c_d_e_f_g_h_i_j");
		expect(sanitizeName("trailing. ")).toBe("trailing");
		expect(sanitizeName(".hidden")).toBe("_hidden");
		expect(sanitizeName("   ")).toBe("Untitled");
		expect(sanitizeName("tab\there")).toBe("tabhere");
		expect(sanitizeName("Ünïcødé & co")).toBe("Ünïcødé & co");
		expect(Array.from(sanitizeName("é".repeat(300))).length).toBe(200);
	});

	it('"#" becomes the linkable "＃" in Obsidian and "#" again in BookStack; the old name is still recognised', () => {
		expect(sanitizeName("C# Guide")).toBe("C＃ Guide");
		expect(sanitizeName("Q&A #2")).toBe("Q&A ＃2");
		expect(remoteNameOf("C＃ Guide")).toBe("C# Guide");
		expect(remoteNameOf(sanitizeName("Ch. #1 & more (5)"))).toBe("Ch. #1 & more (5)");
		expect(legacySanitizeName("C# Guide")).toBe("C# Guide");
		// everything else Obsidian links fine (verified in a real Obsidian): unchanged
		expect(sanitizeName("DIY & Handcrafting (old) [beta] 50% a^b + c, d's 🚀")).toBe("DIY & Handcrafting (old) [beta] 50% a^b + c, d's 🚀");
	});

	it("path helpers", () => {
		expect(dirname("a/b/c.md")).toBe("a/b");
		expect(dirname("a")).toBe("");
		expect(basename("a/b/c.md")).toBe("c.md");
		expect(stripMd("x.MD")).toBe("x");
		expect(rebase("a/b/c", "a/b", "z")).toBe("z/c");
		expect(rebase("a/bc", "a/b", "z")).toBeNull();
	});

	it("uniquePath is case-insensitive", () => {
		const taken = new Set(["s/b/intro.md", "s/b/intro (2).md"]);
		expect(uniquePath("s/b", "Intro", ".md", (p) => taken.has(p))).toBe("s/b/Intro (3).md");
	});
});

describe("the BookStack ID property (optional setting)", () => {
	it("is added among the properties, replaced when wrong, and nothing else changes", () => {
		expect(withNoteId("Body\n", 7)).toBe("---\nbookstack: page/7\n---\nBody\n");
		expect(withNoteId("---\ntags:\n  - a\naliases: [x]\n---\n\nBody\n", 7)).toBe("---\ntags:\n  - a\naliases: [x]\nbookstack: page/7\n---\n\nBody\n");
		expect(withNoteId("---\nbookstack: page/3\ntitle: t\n---\nBody", 7)).toBe("---\nbookstack: page/7\ntitle: t\n---\nBody");
		expect(withNoteId("---\r\ntitle: t\r\n---\r\nBody\r\n", 7)).toBe("---\r\ntitle: t\r\nbookstack: page/7\r\n---\r\nBody\r\n");
		expect(noteIdOf("---\ntitle: t\nbookstack: page/42\n---\nBody")).toBe(42);
		expect(noteIdOf('---\nbookstack: "page/42"\n---\n')).toBe(42);
		expect(noteIdOf("Body with bookstack: page/42")).toBeNull(); // only in the properties
		expect(noteIdOf("---\nbookstack: something else\n---\n")).toBeNull();
		// it never counts as content: what BookStack gets is unchanged
		expect(visibleHash(withNoteId("---\ntags: [a]\n---\nBody\n", 7))).toBe(visibleHash("---\ntags: [a]\n---\nBody\n"));
	});
});

