import { describe, expect, it } from "vitest";
import {
	decodeTag,
	encodeTag,
	hashText,
	inlineTags,
	normalizeText,
	parseNote,
	renderNote,
	sameContent,
} from "../../src/core/content";
import { basename, dirname, rebase, sanitizeName, stripMd, uniquePath } from "../../src/core/names";

describe("normalizeText", () => {
	it("unifies line endings, strips BOM and trailing whitespace", () => {
		expect(normalizeText("﻿a\r\nb\rc\n\n  \n")).toBe("a\nb\nc");
	});
});

describe("tags", () => {
	it("round-trips names and values with spaces", () => {
		const t = { name: "status", value: "in progress" };
		expect(encodeTag(t)).toBe("#status/in_progress");
		expect(decodeTag("#status/in_progress")).toEqual(t);
		expect(decodeTag("#solo")).toEqual({ name: "solo", value: "" });
		expect(decodeTag("#a/b/c")).toEqual({ name: "a", value: "b/c" });
		expect(decodeTag("#")).toBeNull();
	});

	it("finds inline tags but not headings, numbers, code or anchors in words", () => {
		const body = [
			"# Heading",
			"text #idea and #multi/level, (#paren)",
			"issue #123 and color#fff",
			"`#inline_code`",
			"```",
			"#in_fence",
			"```",
		].join("\n");
		expect(inlineTags(body).map((t) => encodeTag(t))).toEqual(["#idea", "#multi/level", "#paren"]);
	});

	it("parses the footer and merges inline + footer tags", () => {
		const n = parseNote("Body #x\n\nTags: #y #z/v_w\n");
		expect(n.body).toBe("Body #x");
		expect(n.footerTags).toEqual([
			{ name: "y", value: "" },
			{ name: "z", value: "v w" },
		]);
		expect(n.tags.map(encodeTag)).toEqual(["#x", "#y", "#z/v_w"]);
	});

	it("does not treat a non-final Tags: line as footer", () => {
		expect(parseNote("Tags: #a\n\nmore text").body).toBe("Tags: #a\n\nmore text");
	});

	it("renders remote content without duplicating inline tags", () => {
		expect(renderNote("Body #x", [{ name: "x", value: "" }, { name: "y", value: "1 2" }])).toBe(
			"Body #x\n\nTags: #y/1_2\n",
		);
		expect(renderNote("", [])).toBe("");
		expect(renderNote("", [{ name: "t", value: "" }])).toBe("Tags: #t\n");
	});

	it("compares local and remote semantically", () => {
		expect(sameContent("Body\r\n\r\nTags: #a\r\n", "Body", [{ name: "a", value: "" }])).toBe(true);
		expect(sameContent("Body #a\n\nTags: #a", "Body #a", [{ name: "a", value: "" }])).toBe(true); // v1 footer
		expect(sameContent("Body", "Body", [{ name: "a", value: "" }])).toBe(false);
		expect(sameContent("Body", "Body changed", [])).toBe(false);
		expect(sameContent("Body\n\nTags: #A", "Body", [{ name: "a", value: "" }])).toBe(true); // case-insensitive
	});

	it("parse → render round-trip is stable", () => {
		const remoteBody = "Hello\n\n- a\n- b";
		const tags = [{ name: "k", value: "v" }];
		const local = renderNote(remoteBody, tags);
		const parsed = parseNote(local);
		expect(parsed.body).toBe(remoteBody);
		expect(renderNote(parsed.body, parsed.tags)).toBe(local);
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
