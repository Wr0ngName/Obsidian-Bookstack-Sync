/**
 * Conversion between a local note and BookStack page content.
 *
 * A local note is the page markdown, optionally followed by a footer line
 *     Tags: #name #name/value #multi_word/some_value
 * holding the BookStack page tags that are not already present inline.
 * Inline hashtags in the body are pushed as tags too (v1 behaviour).
 */
import type { ApiTag } from "./bookstack-api";

const FOOTER_RE = /^Tags:((?:\s+#\S+)*)\s*$/;
// Obsidian-style inline tag: preceded by start/space/punctuation, at least one non-digit.
const INLINE_TAG_RE = /(^|[\s,;(])#([\p{L}\p{N}_\-/]+)/gu;

/** Canonical text form used for every comparison and hash. */
export function normalizeText(text: string): string {
	return text.replace(/^﻿/, "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
}

export function encodeTag(tag: ApiTag): string {
	const enc = (s: string) => s.trim().replace(/[\s#]+/g, "_");
	const name = enc(tag.name).replace(/\//g, "_");
	const value = enc(tag.value ?? "");
	return value ? `#${name}/${value}` : `#${name}`;
}

export function decodeTag(raw: string): ApiTag | null {
	const t = raw.replace(/^#/, "");
	if (!t) return null;
	const slash = t.indexOf("/");
	const dec = (s: string) => s.replace(/_/g, " ").trim();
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

/** Remove fenced code blocks and inline code before scanning for hashtags. */
function stripCode(body: string): string {
	return body
		.replace(/^(```|~~~)[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, "")
		.replace(/`[^`\n]*`/g, "");
}

export function inlineTags(body: string): ApiTag[] {
	const out: ApiTag[] = [];
	const text = stripCode(body);
	for (const m of text.matchAll(INLINE_TAG_RE)) {
		const raw = m[2].replace(/\/+$/, "");
		if (!/[^\d/]/.test(raw)) continue; // purely numeric is not a tag (#123)
		const t = decodeTag(raw);
		if (t) out.push(t);
	}
	return dedupeTags(out);
}

export interface ParsedNote {
	body: string;
	footerTags: ApiTag[];
	/** Tags to send to BookStack: inline ∪ footer. */
	tags: ApiTag[];
}

export function parseNote(text: string): ParsedNote {
	const norm = normalizeText(text);
	const lines = norm.split("\n");
	let footerTags: ApiTag[] = [];
	let body = norm;
	const last = lines[lines.length - 1];
	const m = last !== undefined ? FOOTER_RE.exec(last) : null;
	if (m) {
		footerTags = dedupeTags(
			m[1]
				.split(/\s+/)
				.filter((s) => s.startsWith("#"))
				.map(decodeTag)
				.filter((t): t is ApiTag => t !== null),
		);
		body = normalizeText(lines.slice(0, -1).join("\n"));
	}
	return { body, footerTags, tags: dedupeTags([...inlineTags(body), ...footerTags]) };
}

/** Render remote page content as a local note. */
export function renderNote(markdown: string, tags: ApiTag[]): string {
	const body = normalizeText(markdown);
	const inline = new Set(inlineTags(body).map(tagKey));
	const footer = dedupeTags(tags).filter((t) => !inline.has(tagKey(t)));
	const parts = [body];
	if (footer.length > 0) parts.push(`Tags: ${footer.map(encodeTag).join(" ")}`);
	const text = parts.filter((p) => p !== "").join("\n\n");
	return text === "" ? "" : text + "\n";
}

/** Compare tags through their encoded form, so lossy encodings don't cause ping-pong. */
function tagSet(tags: ApiTag[]): string {
	return dedupeTags(tags)
		.map((t) => encodeTag(t).toLowerCase())
		.sort()
		.join(" ");
}

/** True when a local note and remote page content are semantically identical. */
export function sameContent(localText: string, remoteMarkdown: string, remoteTags: ApiTag[]): boolean {
	const local = parseNote(localText);
	const remoteBody = normalizeText(remoteMarkdown);
	if (local.body !== remoteBody) return false;
	return tagSet(local.tags) === tagSet(dedupeTags([...inlineTags(remoteBody), ...remoteTags]));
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
