import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Integration tests deploy to one shared kind node; run files one at a time to keep it stable.
		fileParallelism: false,
		testTimeout: 480_000,
		hookTimeout: 480_000,
	},
});
