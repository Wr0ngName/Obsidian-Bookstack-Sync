/** Unit checks for the rest of the 1.1.1 review (pure functions). */
import { describe, expect, it } from "vitest";
import { findAssetRefs, toLocalMarkdown, toRemoteMarkdown, type AssetRecord } from "../../src/core/assets";
import { isRecordedRemote, remoteContentHash, remoteIdentity } from "../../src/core/content";
import { findNoteLinks, linksToRemote } from "../../src/core/links";
import { markdownLinks } from "../../src/core/markdown";
import { remoteNameFor } from "../../src/core/names";
import { fileIndex, resolveLinkAmong } from "../../src/core/vault";

describe("BookStack names kept through a rename in the vault", () => {
	it("characters a file name cannot hold are kept where the user did not change them", () => {
		expect(remoteNameFor("Q_ Why not_", "Q: Why?")).toBe("Q: Why not?");
		expect(remoteNameFor("q_ why_", "Q: Why?")).toBe("q: why?"); // case only: all kept
		expect(remoteNameFor("C＃ tips, part 2", "C# tips")).toBe("C# tips, part 2");
		expect(remoteNameFor("Notes", "A/B: c")).toBe("Notes"); // all new: as typed
		expect(remoteNameFor("Plain renamed", "Plain")).toBe("Plain renamed");
		expect(remoteNameFor("a_b", "a_b")).toBe("a_b"); // a real "_" stays "_"
	});
});

describe("remote identity", () => {
	it("exact: a tag renamed only by case or space is a change", () => {
		const a = remoteIdentity("Text", [{ name: "topic", value: "in progress" }]);
		expect(isRecordedRemote(a, "Text", [{ name: "topic", value: "in progress" }])).toBe(true);
		expect(isRecordedRemote(a, "Text", [{ name: "Topic", value: "in progress" }])).toBe(false);
		expect(isRecordedRemote(a, "Text", [{ name: "topic", value: "in_progress" }])).toBe(false);
	});
	it("a baseline saved by 1.1.1 or earlier is still read (compared the way it was made)", () => {
		const legacy = remoteContentHash("Text", [{ name: "topic", value: "x" }]);
		expect(isRecordedRemote(legacy, "Text", [{ name: "topic", value: "x" }])).toBe(true);
		expect(isRecordedRemote(legacy, "Other", [{ name: "topic", value: "x" }])).toBe(false);
		expect(isRecordedRemote(undefined, "Text", [])).toBe(false);
	});
});

describe("links whose text is an image", () => {
	it("are found as links (and the image inside them on its own)", () => {
		const t = "See [![p](pic.png)](Target.md) and ![x](y.png)";
		expect(markdownLinks(t).map((l) => [l.token, l.labelImage ?? false])).toEqual([
			["[![p](pic.png)](Target.md)", true],
			["![p](pic.png)", false],
			["![x](y.png)", false],
		]);
		const [link] = findNoteLinks(t);
		expect([link.linkpath, link.alias, link.imageLabel]).toEqual(["Target.md", "![p](pic.png)", true]);
		expect(findAssetRefs(t).map((r) => r.linkpath)).toEqual(["pic.png", "y.png"]);
	});

	it("to a note: the image stays the link's text (not escaped)", async () => {
		const r = await linksToRemote("[![p](https://bs/img.png)](Target.md)", {
			base: "https://bs",
			resolve: async () => ({ path: "Target.md", id: 7 }),
			headings: async () => [],
			ownHeadings: async () => null,
		});
		expect(r.markdown).toBe("[![p](https://bs/img.png)](https://bs/link/7)");
	});

	it("to a file: the image is converted, the link goes to the file's address; and back exactly", () => {
		const local = "[![thumb](thumb.png)](big.png)";
		const reps = new Map([
			["![thumb](thumb.png)", "![thumb](https://bs/t.png)"],
			[local, "![big.png](https://bs/b.png)"],
		]);
		const remote = toRemoteMarkdown(local, reps);
		expect(remote).toBe("[![thumb](https://bs/t.png)](https://bs/b.png)");
		const recs: AssetRecord[] = [
			{ path: "thumb.png", kind: "image", id: 1, url: "https://bs/t.png", token: "![thumb](thumb.png)", hash: "a" },
			{ path: "big.png", kind: "image", id: 2, url: "https://bs/b.png", token: local, hash: "b" },
		];
		expect(toLocalMarkdown(remote, recs)).toBe(local);
		expect(toLocalMarkdown(remote, [...recs].reverse())).toBe(local);
	});
});

describe("link resolution with a prepared index", () => {
	it("resolves exactly like with the plain list", () => {
		const files = ["A/Note.md", "B/Note.md", "B/pic.png", "Shelf/Book/x y.md", "Deep/a/b/Note.md"];
		const idx = fileIndex(files);
		for (const [lp, from] of [
			["Note.md", "B/other.md"],
			["note.md", "A/z.md"],
			["../B/pic.png", "A/z.md"],
			["Shelf/Book/x y.md", "Q.md"],
			["pic.png", "Shelf/Book/x y.md"],
			["missing.md", "A/z.md"],
		]) {
			expect(resolveLinkAmong(lp, from, idx)).toBe(resolveLinkAmong(lp, from, files));
		}
	});
});
