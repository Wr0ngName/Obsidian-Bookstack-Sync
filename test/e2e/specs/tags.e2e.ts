/**
 * Tags, judged by Obsidian itself: a note written with tags everywhere Obsidian users put them
 * (and many look-alikes that are NOT tags) is synced; BookStack must get exactly the tags
 * Obsidian lists for that note (its own tag parser, getAllTags) — no more, no fewer.
 */
import { browser, expect } from "@wdio/globals";
import { pageByName, seed, wipe } from "../support/bookstack";
import { create, syncNow } from "../support/obsidian";

const NOTE = "Shelf/Book A/Tag zoo.md";
const TEXT = [
	"---",
	"tags: [from-property, prop/nested]",
	"aliases: [Zoo]",
	"---",
	"#start of a line",
	"Text with #inline, #nested/tag, #with-dash, #under_score and #CamelCase.",
	"#123 is not a tag, #1st is one, #2024/notes too",
	'After punctuation: (#paren) ,#comma ;#semi "#quoted" !#bang .#dot',
	"Accents #café, emoji #🚀rocket, CJK #日本語",
	"URL https://example.com/page#anchor, [[Intro#Hello]], [a link](#hello), [ext](https://x.y/#frag)",
	"Inline `#code` and",
	"```",
	"#fenced",
	"```",
	"%% #in-comment %%",
	"<!-- #in-html-comment -->",
	"Escaped \\#escaped",
	"Trailing slash #trail/ and a#notatag and #",
	"# Heading, not a tag",
	"## Heading with #tag-in-heading",
	"- list item #listtag",
	"> quote #quotetag",
	"**#bold** _#italic_ ==#highlight==",
	"| table | #intable |",
	"Same tag twice: #inline #INLINE",
	"More look-alikes: [#inbracket] {#inbrace} <#inangle> ~~#strike~~ *#em* #end. #colon: #excl! #q? 'single #after-quote'",
	"Tabs\t#aftertab and a sentence ending with #lasttag",
	"__#strong__ and #ends_with_ and _#mixed_case_tag_",
	"Links: [[#Own heading]] [[Intro#Hello|#alias]] [[Intro]]#afterlink [x](Intro.md)#aftermd",
	"Code next to it: `x`#aftercode ``a ` b`` #afterdouble",
	"  ```js",
	"#indented-fence",
	"  ```",
	"Object-like names: #constructor #__proto__ #toString",
	"",
].join("\n");

/** a BookStack tag as the Obsidian tag it stands for (name/value = nested tag) */
const asObsidian = (t: { name: string; value: string }) => (t.value ? `${t.name}/${t.value}` : t.name).toLowerCase();
/** "#trail/" is the tag "trail/" for Obsidian; a trailing "/" means nothing in BookStack */
const same = (t: string) => t.replace(/\/+$/, "");

describe("tags (Obsidian's own tag parser decides)", () => {
	before(async () => {
		await wipe();
		await seed();
		await syncNow();
	});

	it("BookStack gets exactly the tags Obsidian lists for the note", async () => {
		await create(NOTE, TEXT);
		await browser.pause(1000); // let Obsidian index it
		const obsidian = await browser.executeObsidian(({ app, obsidian }, p) => {
			const cache = app.metadataCache.getCache(p);
			return (obsidian.getAllTags(cache!) ?? []).map((t: string) => t.replace(/^#/, "").toLowerCase());
		}, NOTE);
		await syncNow();
		const page = await pageByName("Tag zoo");
		const bookstack = (page?.tags ?? []).map(asObsidian);
		const want = [...new Set(obsidian.map(same))].sort();
		const got = [...new Set(bookstack.map(same))].sort();
		console.log("Obsidian:", JSON.stringify(want), "\nBookStack:", JSON.stringify(got));
		expect(got).toEqual(want);
		// the text keeps its inline tags exactly as written
		expect(page!.markdown).toContain("Text with #inline, #nested/tag, #with-dash, #under_score and #CamelCase.");
	});
});
