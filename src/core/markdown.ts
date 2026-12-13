/**
 * Markdown scanning shared by tags, note links and files: what is code, what is a link.
 *
 * Every scan runs on a masked copy of the text (code blanked, same length, same line breaks)
 * and reads or replaces the ORIGINAL text at the same offsets: nothing written inside code is
 * ever read as a tag or a link, nor changed by a conversion.
 */

/**
 * Same-length copy of the text with code blanked (`fill`; line breaks kept):
 * - fenced blocks: ``` or ~~~ (3 or more, may be indented, e.g. in a list), up to a closing
 *   fence of the same kind and at least the same length — or the end of the note if none;
 * - inline code: a run of backticks up to the next run of the same length on the line.
 */
export function maskCode(text: string, fill = " ", inlineEnd = fill): string {
	const blank = (s: string) => s.replace(/[^\n]/g, fill);
	// inline code: its last character can be told apart (`inlineEnd`) — what follows a code span
	// is read as if after a space by Obsidian's tag parser
	const blankInline = (s: string) => blank(s.slice(0, -1)) + inlineEnd;
	let fence: string | null = null;
	const lines = text.split("\n").map((line) => {
		const m = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
		if (fence === null) {
			// an opening ``` fence cannot have a backtick in its info string (CommonMark)
			if (m && !(m[1][0] === "`" && m[2].includes("`"))) {
				fence = m[1];
				return blank(line);
			}
			return maskInlineCode(line, blankInline);
		}
		if (m && m[1][0] === fence[0] && m[1].length >= fence.length && m[2].trim() === "") fence = null;
		return blank(line);
	});
	return lines.join("\n");
}

function maskInlineCode(line: string, blank: (s: string) => string): string {
	if (!line.includes("`")) return line;
	const runs = [...line.matchAll(/`+/g)];
	let out = "";
	let last = 0;
	for (let i = 0; i < runs.length; i++) {
		const open = runs[i];
		if (open.index < last) continue;
		const close = runs.slice(i + 1).find((r) => r[0].length === open[0].length);
		if (!close) continue; // a lone run of backticks is literal text
		const end = close.index + close[0].length;
		out += line.slice(last, open.index) + blank(line.slice(open.index, end));
		last = end;
		i = runs.indexOf(close);
	}
	return out + line.slice(last);
}

export interface WikiLink {
	/** offset of the token in the text */
	index: number;
	/** exact text, e.g. "![[radar.png|300]]" */
	token: string;
	embed: boolean;
	/** what is between "[[" and the "|" ("\|" in tables read as "|") */
	target: string;
	/** the target before any "#" (trimmed) */
	linkpath: string;
	/** the target after the first "#", "" if none */
	subpath: string;
	/** after the "|", null if none */
	alias: string | null;
}

export interface MarkdownLink {
	index: number;
	token: string;
	embed: boolean;
	/** the label / alt text, "\]" "\[" "\\" unescaped */
	label: string;
	/** the target as written, without the <…> */
	target: string;
	/** the link's text is an image, `[![alt](img)](target)`: `label` is that image's markdown, as written */
	labelImage?: boolean;
}

// a name may contain "]" ("Notes [draft]"): the link ends at the LAST "]]" of a run of brackets
// (Obsidian reads [[Notes [draft]]] as "Notes [draft]"); no lookbehind anywhere (older iOS)
const WIKI_RE = /(!?)\[\[([^\n]+?)\]\](?!\])/g;
// the label may hold escaped brackets; the target may be in <…> or hold balanced parentheses
// (Obsidian writes "Tools%20(old)/a.png" unencoded); an optional "title". A link whose label is
// an image, `[![alt](img)](target)`, is not read as a link: the image inside it is found on its own.
const MD_RE = /(!?)\[(?!!\[)((?:\\.|[^\]\n\\])*)\]\(\s*(<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\s*\)/g;

// a link whose text is one image, `[![alt](img.png)](target)` (the image itself is found by MD_RE)
const IMG_LINK_RE = /\[(!\[(?:\\.|[^\]\n\\])*\]\(\s*(?:<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\s*\))\]\(\s*(<[^>\n]+>|(?:[^()\s]|\([^()\s]*\))+)(?:\s+"[^"\n]*")?\s*\)/g;

/** [[wikilinks]] and ![[embeds]] outside code, in order. */
export function wikiLinks(text: string, masked = maskCode(text)): WikiLink[] {
	return [...masked.matchAll(WIKI_RE)].map((m) => {
		const token = text.slice(m.index, m.index + m[0].length);
		const inner = token.slice(m[1].length + 2, -2).replace(/\\\|/g, "|");
		const bar = inner.indexOf("|");
		const target = bar === -1 ? inner : inner.slice(0, bar);
		const hash = target.indexOf("#");
		return {
			index: m.index,
			token,
			embed: m[1] === "!",
			target,
			linkpath: (hash === -1 ? target : target.slice(0, hash)).trim(),
			subpath: hash === -1 ? "" : target.slice(hash + 1),
			alias: bar === -1 ? null : inner.slice(bar + 1),
		};
	});
}

/**
 * [markdown](links) and ![images](…) outside code, in order. A link whose text is an image is
 * listed as well as the image inside it (its range contains the image's).
 */
export function markdownLinks(text: string, masked = maskCode(text)): MarkdownLink[] {
	const unbracket = (t: string) => (t.startsWith("<") ? t.slice(1, -1) : t);
	const plain: MarkdownLink[] = [...masked.matchAll(MD_RE)].map((m) => ({
		index: m.index,
		token: text.slice(m.index, m.index + m[0].length),
		embed: m[1] === "!",
		label: m[2].replace(/\\([[\]\\])/g, "$1"),
		target: unbracket(m[3]),
	}));
	const withImage: MarkdownLink[] = [...masked.matchAll(IMG_LINK_RE)].map((m) => ({
		index: m.index,
		token: text.slice(m.index, m.index + m[0].length),
		embed: false,
		label: text.slice(m.index + 1, m.index + 1 + m[1].length),
		target: unbracket(m[2]),
		labelImage: true,
	}));
	return [...plain, ...withImage].sort((a, b) => a.index - b.index);
}

/**
 * The text with every match of `re` OUTSIDE code replaced by `rep(match)` (`re` must be
 * global; `rep` gets the original text of the match and its groups; undefined = unchanged).
 */
export function replaceOutsideCode(text: string, re: RegExp, rep: (m: RegExpMatchArray) => string | undefined): string {
	const masked = maskCode(text);
	let out = "";
	let last = 0;
	for (const mm of masked.matchAll(re)) {
		const original = text.slice(mm.index, mm.index + mm[0].length);
		const m = original.match(new RegExp(re.source, re.flags.replace("g", ""))) ?? mm;
		const r = rep(m);
		if (r === undefined) continue;
		out += text.slice(last, mm.index) + r;
		last = mm.index + mm[0].length;
	}
	return out + text.slice(last);
}
