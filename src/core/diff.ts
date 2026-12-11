/**
 * Line diff of two versions of a note, for the conflict dialog: aligned rows (same / changed /
 * only on the left / only on the right), changed lines with their differing words marked, and
 * long unchanged stretches folded. Pure: no Obsidian dependency.
 */

export type RowKind = "same" | "change" | "left" | "right" | "fold";

export interface Segment {
	text: string;
	/** differs from the other side */
	diff: boolean;
}

export interface DiffRow {
	kind: RowKind;
	left?: Segment[];
	right?: Segment[];
	/** "fold": how many unchanged lines are hidden */
	hidden?: number;
}

/** Longest-common-subsequence pairs of two sequences (indices), cheap for the usual small edits. */
function lcsPairs<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): [number, number][] {
	// common prefix / suffix first: most conflicts touch a few lines of a long note
	let start = 0;
	while (start < a.length && start < b.length && eq(a[start], b[start])) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && eq(a[endA - 1], b[endB - 1])) {
		endA--;
		endB--;
	}
	const pairs: [number, number][] = [];
	for (let i = 0; i < start; i++) pairs.push([i, i]);
	const n = endA - start;
	const m = endB - start;
	if (n > 0 && m > 0 && n * m <= 4_000_000) {
		// classic DP on the middle part
		const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
		for (let i = n - 1; i >= 0; i--) {
			for (let j = m - 1; j >= 0; j--) {
				dp[i][j] = eq(a[start + i], b[start + j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
			}
		}
		let i = 0;
		let j = 0;
		while (i < n && j < m) {
			if (eq(a[start + i], b[start + j])) {
				pairs.push([start + i, start + j]);
				i++;
				j++;
			} else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
			else j++;
		}
	}
	for (let k = 0; k < a.length - endA; k++) pairs.push([endA + k, endB + k]);
	return pairs;
}

/** Words and the spaces between them, so a changed line shows exactly which words differ. */
function words(line: string): string[] {
	return line.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

function wordSegments(left: string, right: string): { left: Segment[]; right: Segment[] } {
	const a = words(left);
	const b = words(right);
	const pairs = lcsPairs(a, b, (x, y) => x === y);
	const keepA = new Set(pairs.map(([i]) => i));
	const keepB = new Set(pairs.map(([, j]) => j));
	const seg = (tokens: string[], keep: Set<number>): Segment[] => {
		const out: Segment[] = [];
		tokens.forEach((t, i) => {
			const diff = !keep.has(i);
			const last = out[out.length - 1];
			if (last && last.diff === diff) last.text += t;
			else out.push({ text: t, diff });
		});
		return out;
	};
	return { left: seg(a, keepA), right: seg(b, keepB) };
}

/**
 * Rows of a side-by-side diff. Lines only on one side next to lines only on the other are
 * paired as "change" rows (with word marks); unchanged runs longer than 2×`context`+1 are folded.
 */
export function diffLines(leftText: string, rightText: string, context = 2): DiffRow[] {
	const a = leftText.replace(/\r\n?/g, "\n").split("\n");
	const b = rightText.replace(/\r\n?/g, "\n").split("\n");
	const pairs = lcsPairs(a, b, (x, y) => x === y);
	const rows: DiffRow[] = [];
	let i = 0;
	let j = 0;
	const flush = (toI: number, toJ: number) => {
		const onlyA = a.slice(i, toI);
		const onlyB = b.slice(j, toJ);
		const both = Math.min(onlyA.length, onlyB.length);
		for (let k = 0; k < both; k++) {
			const w = wordSegments(onlyA[k], onlyB[k]);
			rows.push({ kind: "change", left: w.left, right: w.right });
		}
		for (const l of onlyA.slice(both)) rows.push({ kind: "left", left: [{ text: l, diff: true }] });
		for (const r of onlyB.slice(both)) rows.push({ kind: "right", right: [{ text: r, diff: true }] });
		i = toI;
		j = toJ;
	};
	for (const [pi, pj] of pairs) {
		flush(pi, pj);
		rows.push({ kind: "same", left: [{ text: a[pi], diff: false }], right: [{ text: b[pj], diff: false }] });
		i = pi + 1;
		j = pj + 1;
	}
	flush(a.length, b.length);
	return fold(rows, context);
}

function fold(rows: DiffRow[], context: number): DiffRow[] {
	const out: DiffRow[] = [];
	let k = 0;
	while (k < rows.length) {
		if (rows[k].kind !== "same") {
			out.push(rows[k++]);
			continue;
		}
		let end = k;
		while (end < rows.length && rows[end].kind === "same") end++;
		const run = rows.slice(k, end);
		const atStart = k === 0;
		const atEnd = end === rows.length;
		const keepHead = atStart ? 0 : context;
		const keepTail = atEnd ? 0 : context;
		if (run.length > keepHead + keepTail + 1) {
			out.push(...run.slice(0, keepHead));
			out.push({ kind: "fold", hidden: run.length - keepHead - keepTail });
			out.push(...run.slice(run.length - keepTail));
		} else {
			out.push(...run);
		}
		k = end;
	}
	return out;
}

/** How many lines differ (for the dialog's summary). */
export function changedLines(rows: DiffRow[]): number {
	return rows.filter((r) => r.kind === "change" || r.kind === "left" || r.kind === "right").length;
}
