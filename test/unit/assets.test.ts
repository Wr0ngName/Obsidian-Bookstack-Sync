import { describe, expect, it } from "vitest";
import {
	base64ToBytes,
	findAssetRefs,
	fileToken,
	findRemoteAssetRefs,
	hashBytes,
	isMarkdownToken,
	markdownFileToken,
	obsidianLinkPath,
	remoteToken,
	toLocalMarkdown,
	toRemoteMarkdown,
} from "../../src/core/assets";
import { attachmentFolderFor, resolveLinkAmong } from "../../src/core/vault";

describe("findAssetRefs", () => {
	it("finds wiki and markdown embeds/links to non-note files, outside code", () => {
		const body = [
			"![[radar.png]] and ![[img/b.jpg|300]] and ![[Doc.pdf#page=2]]",
			"[[manual.pdf]] [[Other note]] [[note.md]] ![[Embedded note]]",
			"![alt text](../assets/c%20d.png) ![](<e f.gif> \"title\") [spec](spec.docx)",
			"![remote](https://x.y/z.png) [site](http://a.b/c.pdf) [anchor](#h)",
			"`![[in-code.png]]`",
			"```",
			"![[in-fence.png]]",
			"```",
		].join("\n");
		expect(findAssetRefs(body).map((r) => [r.token, r.linkpath, r.label])).toEqual([
			["![[radar.png]]", "radar.png", "radar.png"],
			["![[img/b.jpg|300]]", "img/b.jpg", "b.jpg"],
			["![[Doc.pdf#page=2]]", "Doc.pdf", "Doc.pdf"],
			["[[manual.pdf]]", "manual.pdf", "manual.pdf"],
			["![alt text](../assets/c%20d.png)", "../assets/c d.png", "alt text"],
			['![](<e f.gif> "title")', "e f.gif", "e f.gif"],
			["[spec](spec.docx)", "spec.docx", "spec"],
		]);
	});
});

describe("rewriting", () => {
	const url = "https://bs.test/uploads/images/gallery/2026-12/radar.png";
	const att = "https://bs.test/attachments/7";
	const assets = [
		{ path: "radar.png", kind: "image" as const, id: 1, url, token: "![[radar.png]]", hash: "h" },
		{ path: "a/manual.pdf", kind: "file" as const, id: 7, url: att, token: "[[manual.pdf]]", hash: "h" },
	];

	it("round-trips local → remote → local", () => {
		const local = "Intro\n\n![[radar.png]]\n\nSee [[manual.pdf]] and `![[radar.png]]`.";
		const remote = toRemoteMarkdown(
			local,
			new Map([
				["![[radar.png]]", remoteToken("image", "radar.png", url)],
				["[[manual.pdf]]", remoteToken("file", "manual.pdf", att)],
			]),
		);
		expect(remote).toBe(`Intro\n\n![radar.png](${url})\n\nSee [manual.pdf](${att}) and \`![[radar.png]]\`.`);
		expect(toLocalMarkdown(remote, assets)).toBe(local);
	});

	it("maps remote markup by URL even if BookStack changed the label", () => {
		expect(toLocalMarkdown(`![edited alt](${url} "t") [x](${att})`, assets)).toBe("![[radar.png]] [[manual.pdf]]");
		expect(toLocalMarkdown("![other](https://elsewhere/a.png)", assets)).toBe("![other](https://elsewhere/a.png)");
	});
});

describe("attachmentFolderFor (Obsidian's 'Default location for new attachments')", () => {
	it("applies the setting from the note's folder, even before the note exists", () => {
		const note = "bookstack/DIY & Handcrafting/NodeMCU/Resources/Page.md";
		expect(attachmentFolderFor("/", note)).toBe("");
		expect(attachmentFolderFor("", note)).toBe("");
		expect(attachmentFolderFor("./", note)).toBe("bookstack/DIY & Handcrafting/NodeMCU/Resources");
		expect(attachmentFolderFor("./_attachments", note)).toBe("bookstack/DIY & Handcrafting/NodeMCU/Resources/_attachments");
		expect(attachmentFolderFor("Files/Images/", note)).toBe("Files/Images");
		expect(attachmentFolderFor("./_attachments", "Top.md")).toBe("_attachments");
	});
});

describe("resolveLinkAmong", () => {
	const files = ["radar.png", "DIY/Book/img.png", "DIY/Book/Chap/img.png", "x/y/deep.pdf", "Shelf/B/n.md"];
	it("follows Obsidian-like rules", () => {
		expect(resolveLinkAmong("radar.png", "DIY/Book/Chap/n.md", files)).toBe("radar.png");
		expect(resolveLinkAmong("img.png", "DIY/Book/Chap/n.md", files)).toBe("DIY/Book/Chap/img.png"); // same folder first
		expect(resolveLinkAmong("img.png", "Other/n.md", files)).toBe("DIY/Book/img.png"); // shortest path
		expect(resolveLinkAmong("../img.png", "DIY/Book/Chap/n.md", files)).toBe("DIY/Book/img.png");
		expect(resolveLinkAmong("deep.pdf", "a.md", files)).toBe("x/y/deep.pdf");
		expect(resolveLinkAmong("RADAR.PNG", "a.md", files)).toBe("radar.png");
		expect(resolveLinkAmong("missing.png", "a.md", files)).toBeNull();
	});
});

describe("findRemoteAssetRefs", () => {
	it("finds BookStack-hosted images and attachment links, host-independently", () => {
		const md = [
			"![a](http://bs.local/uploads/images/gallery/2026-12/x%20y.png)",
			"![b](https://cdn.example/uploads/images/gallery/2026-12/z.png?v=2)",
			"![c](https://example.com/pic.png)",
			"[doc](https://bs.local/attachments/12) [doc again](https://bs.local/attachments/12)",
			"[site](https://example.com/attachments/notes)",
			"`![d](http://bs.local/uploads/images/gallery/code.png)`",
		].join("\n");
		expect(findRemoteAssetRefs(md)).toEqual([
			{ kind: "image", url: "http://bs.local/uploads/images/gallery/2026-12/x%20y.png", imagePath: "/uploads/images/gallery/2026-12/x%20y.png" },
			{ kind: "image", url: "https://cdn.example/uploads/images/gallery/2026-12/z.png?v=2", imagePath: "/uploads/images/gallery/2026-12/z.png" },
			{ kind: "file", url: "https://bs.local/attachments/12", attachmentId: 12 },
		]);
	});

	it("finds an image inside a link (BookStack's editor: resized copy, linked to the full image)", () => {
		const md =
			"[![ESP8266-pinout.webp](https://docs.example/uploads/images/gallery/2024-09/scaled-1680-/R8Bx-esp.webp)](https://docs.example/uploads/images/gallery/2024-09/R8Bx-esp.webp)\n" +
			"[![thumb](http://bs.local/uploads/images/gallery/2024-09/thumbs-150-150/t.png)](https://example.com/page)";
		expect(findRemoteAssetRefs(md)).toEqual([
			{
				kind: "image",
				url: "https://docs.example/uploads/images/gallery/2024-09/scaled-1680-/R8Bx-esp.webp",
				imagePath: "/uploads/images/gallery/2024-09/R8Bx-esp.webp", // the image itself, not the resized copy
				inLink: true,
			},
			{ kind: "image", url: "http://bs.local/uploads/images/gallery/2024-09/thumbs-150-150/t.png", imagePath: "/uploads/images/gallery/2024-09/t.png", inLink: true },
		]);
	});

	it("an image inside a link stays inside its link both ways", () => {
		const url = "https://bs.test/uploads/images/gallery/2024-09/scaled-1680-/esp.webp";
		const full = "https://bs.test/uploads/images/gallery/2024-09/esp.webp";
		const local = `[![esp.webp](Shelf/Book%20A/_attachments/esp.webp)](${full})`;
		const remote = `[![esp.webp](${url})](${full})`;
		const rec = { path: "Shelf/Book A/_attachments/esp.webp", kind: "image" as const, id: 3, url, token: "![esp.webp](Shelf/Book%20A/_attachments/esp.webp)", hash: "h" };
		expect(toLocalMarkdown(remote, [rec])).toBe(local);
		expect(findAssetRefs(local).map((r) => [r.token, r.linkpath, r.label])).toEqual([
			["![esp.webp](Shelf/Book%20A/_attachments/esp.webp)", "Shelf/Book A/_attachments/esp.webp", "esp.webp"],
		]);
		expect(toRemoteMarkdown(local, new Map([[rec.token, remoteToken("image", "esp.webp", url)]]))).toBe(remote);
		// a local image the user linked somewhere: the image is the asset, the link stays
		expect(findAssetRefs("[![](pics/a.png)](https://example.com)").map((r) => r.token)).toEqual(["![](pics/a.png)"]);
		// a link label that merely starts with "!" is still a link
		expect(findAssetRefs("[!important](spec.pdf)").map((r) => r.token)).toEqual(["[!important](spec.pdf)"]);
	});

	it("ignores markers when converting back", () => {
		const url = "http://bs.local/uploads/images/gallery/x.png";
		expect(toLocalMarkdown(`![a](${url})`, [{ path: "", kind: "image", id: 0, url, token: "", hash: "skipped" }])).toBe(`![a](${url})`);
	});

	it("decodes base64", () => {
		expect(Array.from(base64ToBytes("AAH/"))).toEqual([0, 1, 255]);
	});
});

describe("obsidianLinkPath (what a real Obsidian 1.15 follows in a markdown link)", () => {
	it("keeps & and the like, encodes spaces, %, brackets, parentheses and non-ASCII", () => {
		// "%26" is NOT read back as "&" by Obsidian: that link was "not found"
		expect(obsidianLinkPath("bookstack/DIY & Handcrafting/_attachments/pin.webp")).toBe("bookstack/DIY%20&%20Handcrafting/_attachments/pin.webp");
		expect(obsidianLinkPath("Tools (old)/a.png")).toBe("Tools%20%28old%29/a.png");
		expect(obsidianLinkPath("50% done/a.png")).toBe("50%25%20done/a.png");
		expect(obsidianLinkPath("Brackets [x]/a^b.png")).toBe("Brackets%20%5Bx%5D/a%5Eb.png");
		expect(obsidianLinkPath("Café/é.png")).toBe("Caf%C3%A9/%C3%A9.png");
		expect(markdownFileToken("image", "DIY & X/p.png")).toBe("![p.png](DIY%20&%20X/p.png)");
		expect(markdownFileToken("file", "a/[b].pdf")).toBe("[b.pdf](a/%5Bb%5D.pdf)");
		expect(isMarkdownToken("![p.png](x.png)")).toBe(true);
		expect(isMarkdownToken("![[x.png]]")).toBe(false);
		expect(isMarkdownToken("[[x.pdf]]")).toBe(false);
	});

	it("fileToken: the link form for a downloaded file", () => {
		expect(fileToken("image", "bookstack/Book/_attachments/a b.png", false)).toBe("![[bookstack/Book/_attachments/a b.png]]");
		expect(fileToken("image", "bookstack/Book/_attachments/a b.png", true)).toBe("![a b.png](bookstack/Book/_attachments/a%20b.png)");
		expect(fileToken("image", "bookstack/DIY & X/_attachments/p.png", true)).toBe("![p.png](bookstack/DIY%20&%20X/_attachments/p.png)");
		expect(fileToken("image", "Tools (old)/p.png", false)).toBe("![p.png](Tools%20%28old%29/p.png)");
		// "#" in the path: no path works in Obsidian, the name does (kept unique by the plugin)
		expect(fileToken("image", "bookstack/C# Guide/_attachments/pin out.png", false)).toBe("![[pin out.png]]");
		expect(fileToken("image", "bookstack/C# Guide/_attachments/pin out.png", true)).toBe("![pin out.png](pin%20out.png)");
		expect(fileToken("file", "bookstack/C# Guide/manual (v2).pdf", false)).toBe("[manual (v2).pdf](manual%20%28v2%29.pdf)");
	});

	it("our own parser reads both the new and the old (1.0.2) forms back to the same file", () => {
		for (const t of ["![p](DIY%20&%20X/p.png)", "![p](DIY%20%26%20X/p.png)"]) {
			expect(findAssetRefs(t)[0].linkpath).toBe("DIY & X/p.png");
		}
	});
});

describe("hashBytes", () => {
	it("distinguishes content", () => {
		expect(hashBytes(new Uint8Array([1, 2]))).not.toBe(hashBytes(new Uint8Array([2, 1])));
		expect(hashBytes(new Uint8Array([1, 2]))).toBe(hashBytes(new Uint8Array([1, 2])));
	});
});
