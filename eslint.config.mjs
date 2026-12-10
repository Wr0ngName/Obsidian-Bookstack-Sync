// Same rules as Obsidian's community plugin review (eslint-plugin-obsidianmd, recommended).
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
	// not plugin code: build output, Node build/release scripts, tests and their tooling
	globalIgnores([
		"node_modules",
		"dist",
		"main.js",
		".smoke",
		"esbuild.config.mjs",
		"version-bump.mjs",
		"vitest.config.ts",
		"scripts",
		"test",
		"docker",
	]),
	...obsidianmd.configs.recommended,
	{
		languageOptions: {
			parserOptions: {
				projectService: {
					allowDefaultProject: ["eslint.config.*"],
				},
			},
		},
	},
]);
