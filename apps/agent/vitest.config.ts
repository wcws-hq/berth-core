import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		// Real sockets, real engines and a loaded Docker VM: the 5 s default is too tight.
		testTimeout: 30_000,
		hookTimeout: 60_000,
	},
});
