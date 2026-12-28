import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const API_ORIGIN = "http://127.0.0.1:4100";

export default defineConfig({
	plugins: [react(), tailwindcss()],
	resolve: {
		alias: { "@": new URL("./src", import.meta.url).pathname },
	},
	server: {
		host: "127.0.0.1",
		// the Help guides live in docs/help at the repository root, outside this package
		fs: { allow: [new URL("../..", import.meta.url).pathname] },
		proxy: {
			"/api": { target: API_ORIGIN, changeOrigin: false },
			"/ws": { target: API_ORIGIN, ws: true, changeOrigin: false },
		},
	},
	build: {
		outDir: "dist",
		emptyOutDir: true,
		sourcemap: false,
		target: "es2023",
	},
	test: {
		environment: "jsdom",
		setupFiles: ["./test/setup.ts"],
		include: ["src/**/*.test.{ts,tsx}", "test/**/*.test.{ts,tsx}"],
		css: false,
	},
});
