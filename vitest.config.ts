import { fileURLToPath } from "url";
import { defineConfig } from "vitest/config";

// The Obsidian API is only available inside the app: tests use an in-memory mock.
const obsidianMock = fileURLToPath(new URL("./test/support/obsidian-mock.ts", import.meta.url));

export default defineConfig({
	resolve: { alias: { obsidian: obsidianMock } },
	test: {
		// the integration suite shares one BookStack instance: never run files in parallel
		fileParallelism: false,
		// with --coverage (npm run coverage:*): what src/ code the tests ran, as istanbul JSON for
		// scripts/coverage-report.mjs (merged with the e2e run's) and a summary
		coverage: {
			provider: "v8",
			include: ["src/**/*.ts"],
			reporter: ["json", "text-summary"],
		},
		projects: [
			{
				resolve: { alias: { obsidian: obsidianMock } },
				test: {
					name: "unit",
					include: ["test/unit/**/*.test.ts"],
					environment: "node",
				},
			},
			{
				resolve: { alias: { obsidian: obsidianMock } },
				test: {
					name: "integration",
					include: ["test/integration/**/*.test.ts"],
					environment: "node",
					testTimeout: 120000,
					hookTimeout: 180000,
				},
			},
		],
	},
});
