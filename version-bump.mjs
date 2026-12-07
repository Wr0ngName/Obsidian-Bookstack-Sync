// Invoked by `npm version X.Y.Z` (see package.json "version" script):
// copies the new version into manifest.json and records it in versions.json.
import { readFileSync, writeFileSync } from "fs";

const target = process.env.npm_package_version;
if (!/^\d+\.\d+\.\d+$/.test(target ?? "")) {
	console.error(`Refusing to bump to "${target}": use plain X.Y.Z`);
	process.exit(1);
}

const manifest = JSON.parse(readFileSync("manifest.json", "utf8"));
manifest.version = target;
writeFileSync("manifest.json", JSON.stringify(manifest, null, "\t") + "\n");

const versions = JSON.parse(readFileSync("versions.json", "utf8"));
versions[target] = manifest.minAppVersion;
writeFileSync("versions.json", JSON.stringify(versions, null, "\t") + "\n");
