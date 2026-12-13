/**
 * Conversion between a local note and BookStack page content.
 *
 * A local note = optional YAML frontmatter (Obsidian properties) + the page markdown.
 * - The frontmatter never goes to BookStack, except its `tags` property, which holds the
 *   BookStack page tags (those not already written inline as #hashtags).
 * - Inline #hashtags in the text are page tags too.
 * - Older versions kept tags on a last line `Tags: #a #b`; it is still read (and migrated).
 *
 * BookStack tags are free text (spaces, dots, a value); Obsidian tags are not. A BookStack tag
 * is written as a valid Obsidian tag (`name` or `name/value`, other characters → "_"), and the
 * exact BookStack name/value is remembered per note (`TagNames`), so it goes back unchanged.
 * Tags typed in Obsidian go to BookStack exactly as typed (`a/b` = name a, value b).
 */
import type { ApiTag } from "./bookstack-api";
import { maskCode } from "./markdown";

// at least one tag: a last line that is just "Tags:" is the user's text, not a tag line
const FOOTER_RE = /^Tags:((?:\s+#\S+)+)\s*$/;
// What Obsidian itself takes as a tag (verified against its own parser, getAllTags, in
// test/e2e/specs/tags.e2e.ts): letters, digits, marks, emoji, "_", "-", "/"; the "#" at the
// start of a line, after a space, after "[" or right after formatting marks (**#bold**, _#i_,
// ==#h==, ~~#s~~) — not after other punctuation ("(#x", ",#x", "{#x" are not tags). At least
// one non-digit.
const TAG_CHARS = "\\p{L}\\p{N}\\p{M}\\p{Extended_Pictographic}_\\-/";
const INLINE_TAG_RE = new RegExp(`(^|[\\s*_=~[])#([${TAG_CHARS}]+)`, "gu");
const TAG_KEY_RE = /^(tags|tag)\s*:(.*)$/;
const PLAIN_TAG_RE = new RegExp(`^[${TAG_CHARS.replace("\\-/", "")}][${TAG_CHARS}]*$`, "u");

/** Canonical text form used for every comparison and hash. */
export function normalizeText(text: string): string {
	return text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

/** Remembered exact BookStack tags of a note, by lower-cased Obsidian tag text. */
export type TagNames = Record<string, ApiTag>;

/** Obsidian tag text (without "#") for a BookStack tag. */
export function tagText(tag: ApiTag): string {
	const enc = (s: string, keepSlash: boolean) =>
		s
			.trim()
			.replace(/\s+/g, "_")
			.replace(new RegExp(`[^${keepSlash ? TAG_CHARS : TAG_CHARS.replace("/", "")}]`, "gu"), "_");
	const name = enc(tag.name, false);
	const value = enc(tag.value ?? "", true);
	return value ? `${name}/${value}` : name;
}

export function encodeTag(tag: ApiTag): string {
	return `#${tagText(tag)}`;
}

/**
 * BookStack tag for an Obsidian tag. `legacy`: notes synced by older versions encoded spaces
 * as "_"; they are decoded back until the note's exact names are known.
 */
export function decodeTag(raw: string, legacy = false): ApiTag | null {
	const t = raw.replace(/^#/, "").trim();
	if (!t) return null;
	const slash = t.indexOf("/");
	const dec = (s: string) => (legacy ? s.replace(/_/g, " ") : s).trim();
	const name = dec(slash === -1 ? t : t.slice(0, slash));
	const value = slash === -1 ? "" : dec(t.slice(slash + 1));
	if (!name) return null;
	return { name, value };
}

function tagKey(t: ApiTag): string {
	return `${t.name.trim().toLowerCase()}\u0000${(t.value ?? "").trim().toLowerCase()}`;
}

export function dedupeTags(tags: ApiTag[]): ApiTag[] {
	const seen = new Set<string>();
	const out: ApiTag[] = [];
	for (const t of tags) {
		const k = tagKey(t);
		if (!seen.has(k)) {
			seen.add(k);
			out.push({ name: t.name.trim(), value: (t.value ?? "").trim() });
		}
	}
	return out;
}

function dedupeTokens(tokens: string[]): string[] {
	const seen = new Set<string>();
	return tokens.filter((t) => {
		const k = t.toLowerCase();
		if (seen.has(k)) return false;
		seen.add(k);
		return true;
	});
}

/** The exact BookStack tags to remember for a note. */
export function rememberTags(tags: ApiTag[]): TagNames {
	// keys are tag texts: "#__proto__" or "#constructor" are tags like any other
	const out = Object.create(null) as TagNames;
	for (const t of dedupeTags(tags)) out[tagText(t).toLowerCase()] = t;
	return out;
}

/** The remembered tag for a tag text (own entries only: never something inherited by every object). */
function knownTag(names: TagNames | undefined, text: string): ApiTag | undefined {
	return names && Object.prototype.hasOwnProperty.call(names, text) ? names[text] : undefined;
}

/** BookStack tags for Obsidian tag texts: the remembered exact tag, else the text as typed. */
export function toApiTags(tokens: string[], names: TagNames | undefined): ApiTag[] {
	const out: ApiTag[] = [];
	for (const tok of tokens) {
		const known = knownTag(names, tok.replace(/^#/, "").toLowerCase());
		const t = known ?? decodeTag(tok);
		if (t) out.push(t);
	}
	return dedupeTags(out);
}

/**
 * The text scanned for hashtags: code, HTML comments, [[wikilinks]] and link targets blanked
 * (same length) with a character that is neither a space nor a mark, so nothing inside them is
 * a tag. Right AFTER a code span or a link, Obsidian does start a tag ("`x`#a", "[[N]]#a",
 * "[x](N.md)#a" are tags — checked in a real Obsidian, test/e2e/specs/tags.e2e.ts): those end
 * with a space.
 */
function tagScanText(body: string): string {
	const fill = "\u0001";
	const blank = (m: string) => m.replace(/[^\n]/g, fill);
	const inline = (m: string) => blank(m.slice(0, -1)) + " ";
	return maskCode(body, fill, " ")
		.replace(/<!--[\s\S]*?-->/g, blank) // Obsidian ignores tags in HTML comments (not in %% comments)
		.replace(/\[\[[^\n]+?\]\](?!\])/g, inline) // [[#Heading]], [[Note|#x]] are links, not tags
		.replace(/\]\([^)\n]*\)/g, (m) => "]" + inline(m.slice(1))); // [text](#heading) is a link, not a tag
}

function inlineTokens(body: string): string[] {
	const out: string[] = [];
	const text = tagScanText(body);
	for (const m of text.matchAll(INLINE_TAG_RE)) {
		let raw = m[2];
		if (m[1] === "_") {
			// _#italic_ / __#strong__: the closing underscores end the emphasis, not the tag
			let open = 0;
			for (let k = m.index + m[1].length - 1; k >= 0 && text[k] === "_"; k--) open++;
			raw = raw.replace(new RegExp(`_{1,${open}}$`), "");
		}
		raw = raw.replace(/\/+$/, "");
		if (!/[^\d/]/.test(raw)) continue; // purely numeric is not a tag (#123)
		out.push(raw);
	}
	return dedupeTokens(out);
}

export function inlineTags(body: string): ApiTag[] {
	return toApiTags(inlineTokens(body), {});
}

// ------------------------------------------------------------------ frontmatter

interface Frontmatter {
	/** exact text before the body: "---", the properties, "---" and the blank lines after it */
	prefix: string;
	/** the YAML lines between the two "---" lines */
	lines: string[];
	/** blank lines between the closing "---" and the body */
	gap: string;
}

function splitFrontmatter(norm: string): { fm: Frontmatter | null; rest: string } {
	if (!norm.startsWith("---\n") && norm !== "---") return { fm: null, rest: norm };
	const lines = norm.split("\n");
	const end = lines.findIndex((l, i) => i > 0 && (l === "---" || l === "..."));
	if (end === -1) return { fm: null, rest: norm };
	const after = lines.slice(end + 1);
	let blank = 0;
	while (blank < after.length && after[blank].trim() === "") blank++;
	const gap = after
		.slice(0, blank)
		.map((l) => l + "\n")
		.join("");
	const prefix = lines.slice(0, end + 1).join("\n") + "\n" + gap;
	return { fm: { prefix, lines: lines.slice(1, end), gap }, rest: after.slice(blank).join("\n") };
}

/** The frontmatter of a note prefix (as returned by parseNote), with its exact blank lines. */
function prefixFrontmatter(prefix: string): Frontmatter | null {
	if (prefix === "") return null;
	// a sentinel body keeps the blank lines after the closing "---" (trimming would lose them)
	const { fm } = splitFrontmatter(prefix.replace(/\r\n?/g, "\n") + "\u0001");
	return fm;
}

function isBlockLine(l: string): boolean {
	return /^\s*-(\s|$)/.test(l) || /^\s+\S/.test(l) || l.trim() === "";
}

/** The tags property in the YAML lines: its lines [start, end) and its items. */
function findTagsProperty(lines: string[]): { start: number; end: number; items: string[] } | null {
	const start = lines.findIndex((l) => TAG_KEY_RE.test(l));
	if (start === -1) return null;
	const inline = (TAG_KEY_RE.exec(lines[start])?.[2] ?? "").replace(/\s+#.*$/, "").trim();
	let end = start + 1;
	const items: string[] = [];
	if (/^(null|~)$/i.test(inline)) {
		// YAML for "no value": no tags (not a tag named "null")
	} else if (inline !== "") {
		const flow = /^\[(.*)\]$/.exec(inline);
		// a list [a, b], or a text "a, b" / a b (quoted or not) holding one or more tags
		items.push(...(flow ? splitFlow(flow[1]) : unquote(inline).split(/[,\s]+/)));
	} else {
		// block sequence: "- item" lines, until the next property
		while (end < lines.length && isBlockLine(lines[end])) {
			const m = /^\s*-\s*(.*)$/.exec(lines[end]);
			if (m) items.push(m[1]);
			end++;
		}
		while (end > start + 1 && lines[end - 1].trim() === "") end--; // trailing blank lines stay
	}
	const clean = items
		.map((i) => unquote(i.replace(/\s+#.*$/, "").trim()))
		.map((i) => i.replace(/^#/, "").trim())
		.filter((i) => i !== "");
	return { start, end, items: clean };
}

function splitFlow(s: string): string[] {
	const out: string[] = [];
	let cur = "";
	let quote: string | null = null;
	for (const ch of s) {
		if (quote) {
			cur += ch;
			if (ch === quote) quote = null;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			cur += ch;
		} else if (ch === ",") {
			out.push(cur);
			cur = "";
		} else cur += ch;
	}
	out.push(cur);
	return out;
}

function unquote(s: string): string {
	if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
		try {
			return JSON.parse(s) as string;
		} catch {
			return s.slice(1, -1);
		}
	}
	if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
	return s;
}

/** A YAML list item that YAML reads back as this exact string (never a number, boolean, null…). */
function yamlItem(t: string): string {
	const scalarLike = /^[\d._+-]+$/.test(t) || /^(true|false|yes|no|on|off|null|~)$/i.test(t);
	return PLAIN_TAG_RE.test(t) && !scalarLike ? t : JSON.stringify(t);
}

function sameTokens(a: string[], b: string[]): boolean {
	const k = (x: string[]) => dedupeTokens(x).map((t) => t.toLowerCase()).sort().join("\u0000");
	return k(a) === k(b);
}

/** Frontmatter text with the tags property set to `tags` (removed when empty); untouched if the same. */
function withPropertyTags(fm: Frontmatter | null, tags: string[]): string {
	const want = dedupeTokens(tags);
	const block = want.length ? ["tags:", ...want.map((t) => `  - ${yamlItem(t)}`)] : [];
	if (!fm) return want.length ? `---\n${block.join("\n")}\n---\n` : "";
	const cur = findTagsProperty(fm.lines);
	if (cur ? sameTokens(cur.items, want) : want.length === 0) return fm.prefix; // the user's text stays as is
	const lines = cur ? [...fm.lines.slice(0, cur.start), ...block, ...fm.lines.slice(cur.end)] : [...fm.lines, ...block];
	if (!want.length && lines.every((l) => l.trim() === "")) return ""; // it held nothing but tags
	return `---\n${lines.length ? lines.join("\n") + "\n" : ""}---\n${fm.gap}`;
}

// ------------------------------------------------------------------ notes

export interface ParsedNote {
	/** exact text before the body (frontmatter block), "" if none */
	prefix: string;
	/** what BookStack gets: no frontmatter, no legacy tag line */
	body: string;
	/** tags as written (without "#"): tags property, then inline, then the legacy line */
	tagTokens: string[];
	propertyTags: string[];
	footerTags: ApiTag[];
	/** the note still has the older `Tags:` last line */
	legacyFooter: boolean;
	/** tags as BookStack would get them without remembered names (new notes) */
	tags: ApiTag[];
}

/**
 * The optional BookStack ID property of a synced note, `bookstack: page/123` (setting "Keep the
 * BookStack ID in each note"). Written once; it lets a note be recognised even when the plugin's
 * sync data is lost, or when it was moved outside Obsidian and edited.
 */
export const ID_PROPERTY = "bookstack";
const ID_LINE_RE = /^bookstack\s*:\s*["']?page\/(\d+)["']?\s*$/;

/** The page ID a note's `bookstack` property names, or null. */
export function noteIdOf(text: string): number | null {
	const { fm } = splitFrontmatter(text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
	for (const l of fm?.lines ?? []) {
		const m = ID_LINE_RE.exec(l);
		if (m) return Number(m[1]);
	}
	return null;
}

/** The note with `bookstack: page/<id>` among its properties; nothing else in it changes. */
export function withNoteId(text: string, id: number): string {
	const line = `${ID_PROPERTY}: page/${id}`;
	const bom = text.startsWith("\uFEFF") ? "\uFEFF" : "";
	const crlf = text.includes("\r\n");
	const norm = text.slice(bom.length).replace(/\r\n?/g, "\n");
	const { fm, rest } = splitFrontmatter(norm);
	let out: string;
	if (!fm) {
		out = `---\n${line}\n---\n${norm}`;
	} else {
		const i = fm.lines.findIndex((l) => /^bookstack\s*:/.test(l));
		const lines = i >= 0 ? fm.lines.map((l, k) => (k === i ? line : l)) : [...fm.lines, line];
		out = `---\n${lines.join("\n")}\n---\n${fm.gap}${rest}`;
	}
	return bom + (crlf ? out.replace(/\n/g, "\r\n") : out);
}

export function parseNote(text: string): ParsedNote {
	const norm = normalizeText(text);
	const { fm, rest } = splitFrontmatter(norm);
	const propertyTags = fm ? (findTagsProperty(fm.lines)?.items ?? []) : [];
	const lines = rest.split("\n");
	let footerTokens: string[] = [];
	let body = rest;
	const last = lines[lines.length - 1];
	const m = last !== undefined ? FOOTER_RE.exec(last) : null;
	if (m) {
		footerTokens = m[1]
			.split(/\s+/)
			.filter((s) => s.startsWith("#"))
			.map((s) => s.slice(1));
		body = normalizeText(lines.slice(0, -1).join("\n"));
	}
	const tagTokens = dedupeTokens([...propertyTags, ...inlineTokens(body), ...footerTokens]);
	return {
		prefix: fm?.prefix ?? "",
		body,
		tagTokens,
		propertyTags,
		footerTags: toApiTags(footerTokens, undefined),
		legacyFooter: m !== null,
		tags: toApiTags(tagTokens, undefined),
	};
}

/**
 * The note with its pre-1.0 `Tags:` last line moved into the tags property (same tags, same
 * text otherwise), or null if it has no such line.
 */
export function migrateLegacyFooter(text: string): string | null {
	const note = parseNote(text);
	if (!note.legacyFooter) return null;
	const inline = new Set(inlineTokens(note.body).map((t) => t.toLowerCase()));
	const property = note.tagTokens.filter((t) => !inline.has(t.toLowerCase()));
	const fm = prefixFrontmatter(note.prefix);
	const head = withPropertyTags(fm, property);
	return note.body === "" ? head : head + note.body + "\n";
}

/** The BookStack tags of a local note, using the note's remembered exact names. */
export function noteTags(note: ParsedNote, names: TagNames | undefined): ApiTag[] {
	return toApiTags(note.tagTokens, names);
}

/**
 * Local note text for BookStack content. `prefix`: the note's current frontmatter, kept as is
 * except for the tags property (other properties never go to BookStack, nor come from it).
 */
export function renderNote(markdown: string, tags: ApiTag[], prefix = "", legacyFooter = false): string {
	const body = normalizeText(markdown);
	const inline = new Set(inlineTokens(body).map((t) => t.toLowerCase()));
	const shown = dedupeTags(tags)
		.map(tagText)
		.filter((t) => !inline.has(t.toLowerCase()));
	const fm = prefixFrontmatter(prefix);
	if (legacyFooter) {
		// the note still uses the older "Tags:" last line: keep its format (the user converts
		// it from the settings, if and when they want); its properties stay exactly as they are
		const inProperty = new Set((fm ? (findTagsProperty(fm.lines)?.items ?? []) : []).map((t) => t.toLowerCase()));
		const footer = shown.filter((t) => !inProperty.has(t.toLowerCase()));
		const parts = [body, ...(footer.length ? [`Tags: ${footer.map((t) => `#${t}`).join(" ")}`] : [])].filter((p) => p !== "");
		return keepBody(prefix, body) + (parts.length ? parts.join("\n\n") + "\n" : "");
	}
	const head = keepBody(withPropertyTags(fm, shown), body);
	if (body === "") return head;
	return head + body + "\n";
}

/**
 * A page whose text starts like properties ("---", lines, "---": e.g. a horizontal rule, text and
 * another rule) would be read back as the note's properties — its text lost, never synced back.
 * Without properties of its own, the note gets an empty property block first, so the text stays text.
 */
function keepBody(head: string, body: string): string {
	return head === "" && splitFrontmatter(body).fm !== null ? "---\n---\n" : head;
}

/** Compare tags through their encoded form, so lossy encodings don't cause ping-pong. */
function tagSet(tags: ApiTag[]): string {
	return dedupeTags(tags)
		.map((t) => legacyEncode(t).toLowerCase())
		.sort()
		.join(" ");
}

/** The pre-1.0 encoding, kept for content hashes so existing baselines stay valid. */
function legacyEncode(tag: ApiTag): string {
	const enc = (s: string) => s.trim().replace(/[\s#]+/g, "_");
	const name = enc(tag.name).replace(/\//g, "_");
	const value = enc(tag.value ?? "");
	return value ? `#${name}/${value}` : `#${name}`;
}

/** True when a local note and remote page content are semantically identical. */
export function sameContent(localText: string, remoteMarkdown: string, remoteTags: ApiTag[], names?: TagNames): boolean {
	const local = parseNote(localText);
	const remoteBody = normalizeText(remoteMarkdown);
	if (local.body !== remoteBody) return false;
	const key = (tags: ApiTag[]) =>
		dedupeTags(tags)
			.map(tagKey)
			.sort()
			.join("\u0001");
	const known = { ...rememberTags(remoteTags), ...(names ?? {}) };
	// both sides read with the same names: #inline_tag in the text IS BookStack's "inline tag"
	return key(noteTags(local, known)) === key([...toApiTags(inlineTokens(remoteBody), known), ...remoteTags]);
}

/**
 * Identity of remote page content as saved by versions up to 1.1.1: tags compared through a
 * lossy, case-folded encoding (a tag renamed "Topic" → "topic" or "in progress" → "in_progress"
 * in BookStack looked unchanged). Only read back, for baselines saved by those versions.
 */
export function remoteContentHash(markdown: string, tags: ApiTag[]): string {
	return hashText(`${normalizeText(markdown)}\n\u0000${tagSet(tags)}`);
}

const IDENTITY_V2 = "v2|";

/** Exact BookStack tags, in a stable order (names and values as BookStack has them). */
export function exactTagKey(tags: ApiTag[]): string {
	return tags
		.map((t) => `${t.name.trim()}\u0001${(t.value ?? "").trim()}`)
		.sort()
		.join("\u0002");
}

/** Identity of remote page content (text and exact tags), independent of revision bumps from renames/moves. */
export function remoteIdentity(markdown: string, tags: ApiTag[]): string {
	return IDENTITY_V2 + hashText(`${normalizeText(markdown)}\n\u0000${exactTagKey(tags)}`);
}

/** Is this the remote content recorded as `stored` (an identity, or a hash saved by an earlier version)? */
export function isRecordedRemote(stored: string | undefined, markdown: string, tags: ApiTag[]): boolean {
	if (stored === undefined) return false;
	return stored.startsWith(IDENTITY_V2) ? stored === remoteIdentity(markdown, tags) : stored === remoteContentHash(markdown, tags);
}

/** Identity of what a local note shows BookStack (body and tags): property edits don't count. */
export function visibleHash(text: string): string {
	const n = parseNote(text);
	return hashText(
		`${n.body}\n\u0000${n.tagTokens
			.map((t) => t.toLowerCase())
			.sort()
			.join(" ")}`,
	);
}

/** cyrb53 — fast, well-distributed 53-bit string hash (not cryptographic). */
export function hashText(text: string): string {
	const str = normalizeText(text);
	let h1 = 0xdeadbeef;
	let h2 = 0x41c6ce57;
	for (let i = 0; i < str.length; i++) {
		const ch = str.charCodeAt(i);
		h1 = Math.imul(h1 ^ ch, 2654435761);
		h2 = Math.imul(h2 ^ ch, 1597334677);
	}
	h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
	h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
	return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(16) + ":" + str.length.toString(16);
}
