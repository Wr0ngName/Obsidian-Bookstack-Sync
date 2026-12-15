// Merge coverage (istanbul JSON) from any of: vitest (unit, integration: coverage-final.json) and
// the e2e run (counters read from the real Obsidian, mapped back to src/ through the source map),
// and print it per layer and combined, for the files in src/.
// usage: node scripts/coverage-report.mjs <layer>=<dir-or-json> ...   e.g. unit=coverage/unit/coverage-final.json e2e=coverage/e2e
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import * as path from "path";
import libCoverage from "istanbul-lib-coverage";
import libReport from "istanbul-lib-report";
import libSourceMaps from "istanbul-lib-source-maps";
import reports from "istanbul-reports";

const root = path.resolve(".");
const srcOf = (p) => {
	// paths differ per tool and container (/app/src/…, ../src/…, src/…): keep "src/…"
	const i = p.replace(/\\/g, "/").lastIndexOf("/src/");
	return i === -1 ? (p.startsWith("src/") ? p : null) : p.replace(/\\/g, "/").slice(i + 1);
};

async function load(spec) {
	const files = statSync(spec).isDirectory() ? readdirSync(spec).filter((f) => f.endsWith(".json")).map((f) => path.join(spec, f)) : [spec];
	let map = libCoverage.createCoverageMap({});
	for (const f of files) map.merge(JSON.parse(readFileSync(f, "utf8")));
	// e2e data refers to main.js with its source map: back to the .ts sources
	map = await libSourceMaps.createSourceMapStore().transformCoverage(map);
	const out = libCoverage.createCoverageMap({});
	for (const f of map.files()) {
		const rel = srcOf(f);
		if (!rel || !rel.endsWith(".ts")) continue;
		const fc = map.fileCoverageFor(f).toJSON();
		out.merge({ [path.join(root, rel)]: { ...fc, path: path.join(root, rel) } });
	}
	return out;
}

function summary(name, map) {
	const s = map.getCoverageSummary().toJSON();
	const pct = (k) => `${s[k].pct.toFixed(1)}% (${s[k].covered}/${s[k].total})`;
	console.log(`${name.padEnd(9)} lines ${pct("lines").padEnd(20)} branches ${pct("branches").padEnd(20)} functions ${pct("functions")}`);
}

const showUncovered = process.argv.includes("--uncovered");
const layers = process.argv
	.slice(2)
	.filter((a) => a.includes("="))
	.map((a) => a.split("="))
	.filter(([, p]) => p && existsSync(p));
const all = libCoverage.createCoverageMap({});
console.log("Coverage of src/ (per layer, then combined)");
for (const [name, p] of layers) {
	const m = await load(p);
	summary(name, m);
	all.merge(m);
}
summary("combined", all);
const context = libReport.createContext({ dir: path.join(root, "coverage", "combined"), coverageMap: all, defaultSummarizer: "nested" });
reports.create("text", { skipFull: false }).execute(context);
reports.create("html").execute(context);
reports.create("json-summary").execute(context);

// --uncovered: every line no test ran, with its source, per file
if (showUncovered) {
	for (const f of all.files().sort()) {
		const lines = all.fileCoverageFor(f).getUncoveredLines().map(Number).sort((a, b) => a - b);
		if (lines.length === 0) continue;
		const src = readFileSync(f, "utf8").split("\n");
		console.log(`\n## ${path.relative(root, f).replace(/\\/g, "/")} — ${lines.length} line(s)`);
		for (const n of lines) console.log(`${String(n).padStart(5)}  ${src[n - 1]?.trimEnd() ?? ""}`);
	}
}
