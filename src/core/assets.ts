/**
 * Local file references in notes (images, attachments) and their BookStack form.
 *
 *   Obsidian (local)              BookStack (remote markdown)
 *   ![[radar.png]]                ![radar.png](https://bs/uploads/images/gallery/…/radar.png)
 *   ![alt](../img/radar.png)      ![alt](https://bs/uploads/images/gallery/…/radar.png)
 *   [[manual.pdf]] / ![[x.pdf]]   [manual.pdf](https://bs/attachments/12)
 *   [text](docs/manual.pdf)       [text](https://bs/attachments/12)
 *
 * The mapping is stored per page (AssetRecord) so pulling converts remote URLs back
 * into the exact local syntax, keeping notes stable across round trips.
 */

export const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

export interface AssetRef {
	/** Exact text in the note, e.g. "![[radar.png|300]]". */
	token: string;
	/** Link target as written, without #heading / |alias. */
	linkpath: string;
	/** Alt text / label for the remote form. */
	label: string;
}

export interface AssetRecord {
	/** Vault path of the file. */
	path: string;
	kind: "image" | "file";
	/** BookStack image-gallery id or attachment id. */
	id: number;
	url: string;
	/** Local syntax used when converting remote → local. */
	token: string;
	/** Link target as written in the note (pins the embed to `path`). */
	link?: string;
	/** The file is gone and nothing identical replaced it: BookStack keeps its copy. */
	missing?: boolean;
	mtime?: number;
	hash: string;
	/**
	 * True when the file was uploaded by this plugin. Files downloaded from BookStack
	 * may be used by other pages there: they are never deleted remotely.
	 */
	owned?: boolean;
}

/** A record that only remembers a remote file we chose not to (or could not) download. */
export function isMarker(a: AssetRecord): boolean {
	return a.path === "";
}

export interface RemoteAssetRef {
	kind: "image" | "file";
	url: string;
	/** images: "/uploads/images/…" path (host independent) */
	imagePath?: string;
	/** files: attachment id */
	attachmentId?: number;
	/** an image shown as the label of a link, `[![alt](image)](target)` (BookStack's editor does this) */
	inLink?: boolean;
}

/**
 * BookStack shows resized copies (`…/gallery/2024-09/scaled-1680-/x.png`, `…/thumbs-150-150/x.png`);
 * the image itself, the one BookStack knows by its path, is `…/gallery/2024-09/x.png`.
 */
function originalImagePath(path: string): string {
	return path.replace(/\/(?:scaled|thumbs)-\d*-\d*\//, "/");
}

/** BookStack-hosted images and attachment links in remote markdown, outside code. */
export function findRemoteAssetRefs(markdown: string): RemoteAssetRef[] {
	const masked = maskCode(markdown);
	const out: RemoteAssetRef[] = [];
	const seen = new Set<string>();
	const re = PATTERNS[1];
	re.lastIndex = 0;
	for (const m of masked.matchAll(re)) {
		let url = markdown.slice(m.index, m.index + m[0].length).match(/\]\(\s*<?([^)\s>]+)/)?.[1] ?? "";
		url = url.trim();
		if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
		const isImage = m[0].startsWith("!");
		const clean = url.split(/[?#]/)[0];
		if (isImage) {
			const i = clean.indexOf("/uploads/images/");
			if (i === -1) continue;
			seen.add(url);
			const ref: RemoteAssetRef = { kind: "image", url, imagePath: originalImagePath(clean.slice(i)) };
			if (m.index > 0 && masked[m.index - 1] === "[") ref.inLink = true;
			out.push(ref);
		} else {
			const a = /\/attachments\/(\d+)$/.exec(clean);
			if (!a) continue;
			seen.add(url);
			out.push({ kind: "file", url, attachmentId: Number(a[1]) });
		}
	}
	return out;
}

export function extensionOf(path: string): string {
	const base = path.split("/").pop() ?? "";
	const i = base.lastIndexOf(".");
	return i <= 0 ? "" : base.slice(i + 1).toLowerCase();
}

export function assetKind(path: string): "image" | "file" {
	return IMAGE_EXTENSIONS.has(extensionOf(path)) ? "image" : "file";
}

export function isExternal(target: string): boolean {
	return /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith("#") || target.startsWith("//");
}

/** Only references to non-note files are assets. */
function isAssetTarget(linkpath: string): boolean {
	const ext = extensionOf(linkpath);
	return ext !== "" && ext !== "md";
}

/** Replace fenced code and inline code with same-length blanks so offsets stay valid. */
export function maskCode(body: string): string {
	const blank = (m: string) => m.replace(/[^\n]/g, " ");
	return body.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, blank).replace(/`[^`\n]*`/g, blank);
}

const PATTERNS: RegExp[] = [
	/!?\[\[([^\n]+?)\]\](?!\])/g, // wiki embed / link (a name may contain "]": ends at the last "]]")
	// markdown image / link; a link whose label is an image, `[![alt](img)](target)`, is not read
	// as one link: the image inside it is found on its own (the link around it stays as it is)
	// (the target may hold balanced parentheses, as Obsidian writes them: "Tools%20(old)/a.png")
	/!?\[(?!!\[)([^\]\n]*)\]\(\s*(<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\s*\)/g,
];

/** All asset references outside code, in order of appearance (duplicates kept). */
export function findAssetRefs(body: string): AssetRef[] {
	const masked = maskCode(body);
	const found: { index: number; ref: AssetRef }[] = [];
	for (const re of PATTERNS) {
		re.lastIndex = 0;
		for (const m of masked.matchAll(re)) {
			const token = body.slice(m.index, m.index + m[0].length);
			let linkpath: string;
			let label: string;
			if (m[0].includes("[[")) {
				const inner = m[1];
				linkpath = inner.split("|")[0].split("#")[0].trim();
				label = linkpath.split("/").pop() ?? linkpath;
			} else {
				let target = m[2];
				if (target.startsWith("<")) target = target.slice(1, -1);
				if (isExternal(target)) continue;
				// strip a real #anchor first, then decode each segment (%23 is a literal "#")
				linkpath = target
					.split("#")[0]
					.split("/")
					.map((seg) => {
						try {
							return decodeURIComponent(seg);
						} catch {
							return seg;
						}
					})
					.join("/");
				label = m[1] || (linkpath.split("/").pop() ?? linkpath);
			}
			if (!linkpath || !isAssetTarget(linkpath)) continue;
			found.push({ index: m.index, ref: { token, linkpath, label } });
		}
	}
	return found.sort((a, b) => a.index - b.index).map((f) => f.ref);
}

/**
 * A vault path as the target of a markdown link, in the form Obsidian follows: it decodes link
 * targets like decodeURI, so spaces, "%", brackets and non-ASCII are percent-encoded, while "&",
 * "+", "," … must stay as they are ("%26" is NOT read back as "&" — verified in a real Obsidian).
 * Parentheses are encoded so an unbalanced one cannot end the link. A "#" cannot be linked at
 * all (Obsidian reads it as a heading, encoded or not).
 */
export function obsidianLinkPath(path: string): string {
	return path
		.split("/")
		.map((seg) => encodeURI(seg).replace(/\(/g, "%28").replace(/\)/g, "%29"))
		.join("/");
}

/** The markdown form of a link/embed to a vault file: `![name](path)` / `[name](path)`. */
export function markdownFileToken(kind: "image" | "file", path: string): string {
	const label = (path.split("/").pop() ?? path).replace(/[[\]]/g, "");
	return kind === "image" ? `![${label}](${obsidianLinkPath(path)})` : `[${label}](${obsidianLinkPath(path)})`;
}

/**
 * The link the plugin writes for a file it downloaded at vault path `link`, in a form a real
 * Obsidian follows (all verified in Obsidian 1.15):
 * - a path containing "#" cannot be linked (Obsidian reads "#" as a heading, encoded or not):
 *   the file is linked by its name only, which the plugin keeps unique in the vault;
 * - `markdown` (an image inside a link, where ![[…]] is not displayed) or a name with
 *   characters that break [[wikilinks]]: `![name](encoded path)`;
 * - otherwise `![[path]]`.
 */
export function fileToken(kind: "image" | "file", link: string, markdown: boolean): string {
	const target = link.includes("#") ? (link.split("/").pop() ?? link) : link;
	if (markdown || /[#^[\]|()]/.test(target)) return markdownFileToken(kind, target);
	return kind === "image" ? `![[${target}]]` : `[[${target}]]`;
}

/** True for a token in markdown form (`![x](…)`, `[x](…)`), not a [[wikilink]]. */
export function isMarkdownToken(token: string): boolean {
	return /^!?\[(?!\[)[^\]\n]*\]\(/.test(token);
}

function escapeLabel(s: string): string {
	return s.replace(/[[\]]/g, "");
}

export function remoteToken(kind: "image" | "file", label: string, url: string): string {
	return kind === "image" ? `![${escapeLabel(label)}](${url})` : `[${escapeLabel(label)}](${url})`;
}

/** Rewrite local tokens to their remote form (outside code). */
export function toRemoteMarkdown(body: string, replacements: Map<string, string>): string {
	if (replacements.size === 0) return body;
	const masked = maskCode(body);
	let out = "";
	let last = 0;
	for (const re of PATTERNS) re.lastIndex = 0;
	const hits: { start: number; end: number; text: string }[] = [];
	for (const re of PATTERNS) {
		for (const m of masked.matchAll(re)) {
			const token = body.slice(m.index, m.index + m[0].length);
			const rep = replacements.get(token);
			if (rep !== undefined) hits.push({ start: m.index, end: m.index + m[0].length, text: rep });
		}
	}
	hits.sort((a, b) => a.start - b.start);
	for (const h of hits) {
		if (h.start < last) continue;
		out += body.slice(last, h.start) + h.text;
		last = h.end;
	}
	return out + body.slice(last);
}

function escapeRe(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrite remote URLs we uploaded back to the local syntax recorded for them. */
export function toLocalMarkdown(markdown: string, assets: AssetRecord[] | undefined): string {
	if (!assets || assets.length === 0) return markdown;
	let out = markdown;
	for (const a of assets) {
		if (isMarker(a) || a.id === 0) continue;
		const url = escapeRe(a.url);
		if (a.kind === "image") {
			out = out.replace(new RegExp(`!\\[[^\\]\\n]*\\]\\(<?${url}>?(?:\\s+"[^"\\n]*")?\\)`, "g"), () => a.token);
		} else {
			// a link, not an image embed (no lookbehind: older iOS cannot run it)
			out = out.replace(new RegExp(`(!?)\\[[^\\]\\n]*\\]\\(<?${url}>?\\)`, "g"), (m: string, bang: string) => (bang ? m : a.token));
		}
	}
	return out;
}

/** cyrb53 over bytes. */
export function hashBytes(data: Uint8Array): string {
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < data.length; i++) {
		const ch = data[i];
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16) + ":" + data.length.toString(16);
}

export function base64ToBytes(b64: string): Uint8Array {
	const bin = atob(b64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}
