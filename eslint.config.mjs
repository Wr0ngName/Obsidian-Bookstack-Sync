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
		"coverage",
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
	{
		files: ["src/**/*.ts"],
		rules: {
			// Obsidian UI components have a then() method: a promise callback that returns one (e.g.
			// `.finally(() => button.setDisabled(false))`) makes the promise wait on it forever and
			// freezes the whole app. Promise callbacks get a block body.
			"no-restricted-syntax": [
				"error",
				{
					selector:
						"CallExpression[callee.property.name=/^(then|catch|finally)$/] > ArrowFunctionExpression[body.type='CallExpression'][body.callee.type='MemberExpression'][body.callee.property.name=/^(set|add|on)[A-Z]/]",
					message:
						"Returns an Obsidian component (a thenable) from a promise callback: that freezes Obsidian. Use a block body: () => { component.setX(); }",
				},
			],
		},
	},
]);
