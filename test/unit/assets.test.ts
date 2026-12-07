import { describe, expect, it } from "vitest";
import { base64ToBytes, findAssetRefs, findRemoteAssetRefs, hashBytes, remoteToken, toLocalMarkdown, toRemoteMarkdown } from "../../src/core/assets";
import { resolveLinkAmong } from "../../src/core/vault";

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

	it("ignores markers when converting back", () => {
		const url = "http://bs.local/uploads/images/gallery/x.png";
		expect(toLocalMarkdown(`![a](${url})`, [{ path: "", kind: "image", id: 0, url, token: "", hash: "skipped" }])).toBe(`![a](${url})`);
	});

	it("decodes base64", () => {
		expect(Array.from(base64ToBytes("AAH/"))).toEqual([0, 1, 255]);
	});
});

describe("hashBytes", () => {
	it("distinguishes content", () => {
		expect(hashBytes(new Uint8Array([1, 2]))).not.toBe(hashBytes(new Uint8Array([2, 1])));
		expect(hashBytes(new Uint8Array([1, 2]))).toBe(hashBytes(new Uint8Array([1, 2])));
	});
});
