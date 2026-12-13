// Instrument the built main.js (COVERAGE=1 build, inline source map) with istanbul: the plugin
// then counts what runs in globalThis.__coverage__, inside the real Obsidian of the e2e tests
// (test/e2e/wdio.conf.mts collects it). Never used for release builds.
import { readFileSync, writeFileSync } from "fs";
import { createInstrumenter } from "istanbul-lib-instrument";

const file = "main.js";
const code = readFileSync(file, "utf8");
const m = /\/\/# sourceMappingURL=data:application\/json;base64,([A-Za-z0-9+/=]+)\s*$/.exec(code);
if (!m) throw new Error("main.js has no inline source map: build with COVERAGE=1");
const map = JSON.parse(Buffer.from(m[1], "base64").toString("utf8"));
const instrumenter = createInstrumenter({ coverageVariable: "__coverage__", esModules: false, produceSourceMap: false, compact: false });
const out = instrumenter.instrumentSync(code.slice(0, m.index), file, map);
writeFileSync(file, out);
console.log(`instrumented ${file} for coverage`);
