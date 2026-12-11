import { describe, expect, it } from "vitest";
import { changedLines, diffLines, DiffRow } from "../../src/core/diff";

const show = (rows: DiffRow[]) =>
	rows.map((r) =>
		r.kind === "fold"
			? `… ${r.hidden}`
			: `${r.kind}: ${(r.left ?? []).map((s) => (s.diff ? `[${s.text}]` : s.text)).join("")} | ${(r.right ?? []).map((s) => (s.diff ? `[${s.text}]` : s.text)).join("")}`,
	);

describe("side-by-side diff for the conflict dialog", () => {
	it("aligns lines, marks the words that differ, shows lines only on one side", () => {
		const left = "# Title\nSame line\nThe quick brown fox\nOnly in Obsidian\nEnd";
		const right = "# Title\nSame line\nThe quick red fox\nEnd\nOnly in BookStack";
		expect(show(diffLines(left, right))).toEqual([
			"same: # Title | # Title",
			"same: Same line | Same line",
			"change: The quick [brown] fox | The quick [red] fox",
			"left: [Only in Obsidian] | ",
			"same: End | End",
			"right:  | [Only in BookStack]",
		]);
		expect(changedLines(diffLines(left, right))).toBe(3);
	});

	it("folds long unchanged stretches, keeping 2 lines of context around changes", () => {
		const lines = Array.from({ length: 20 }, (_, i) => `line ${i}`);
		const changed = [...lines];
		changed[10] = "line ten";
		const rows = show(diffLines(lines.join("\n"), changed.join("\n")));
		expect(rows).toEqual(["… 8", "same: line 8 | line 8", "same: line 9 | line 9", "change: line [10] | line [ten]", "same: line 11 | line 11", "same: line 12 | line 12", "… 7"]);
	});

	it("identical texts: nothing differs; Windows line endings do not count", () => {
		expect(changedLines(diffLines("a\r\nb", "a\nb"))).toBe(0);
	});

	it("stays fast on long notes", () => {
		const big = Array.from({ length: 5000 }, (_, i) => `line ${i} with some words`).join("\n");
		const t = Date.now();
		const rows = diffLines(big, big.replace("line 2500 with", "line 2500 without"));
		expect(changedLines(rows)).toBe(1);
		expect(Date.now() - t).toBeLessThan(1000);
	});
});
