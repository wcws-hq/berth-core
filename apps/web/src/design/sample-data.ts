import type { LogLine } from "@/ui/log-viewer";

const ESC = "\u001b";
const c = (code: string, s: string) => `${ESC}[${code}m${s}${ESC}[0m`;

export const BUILD_LOG: LogLine[] = (() => {
	const base = Date.UTC(2026, 10, 14, 9, 41, 12);
	const out: LogLine[] = [];
	const push = (stream: LogLine["stream"], text: string) =>
		out.push({ id: out.length, ts: base + out.length * 137, stream, text });
	push("system", "queued deployment dpl_8fK2x for storefront-api@a41c9e7");
	push("system", "cloning github.com/halloran-supply/storefront (branch main)");
	for (let i = 1; i <= 14; i++) {
		push(
			"stdout",
			`${c("36", `#${i}`)} [build ${i}/14] ${i % 3 === 0 ? "RUN pnpm install --frozen-lockfile" : "COPY packages/ ./packages/"}`,
		);
	}
	push("stdout", c("32;1", "added 1184 packages in 12.4s"));
	for (let i = 0; i < 400; i++) {
		const ms = 12 + ((i * 37) % 180);
		push(
			"stdout",
			`${c("90", "vite")} ${c("2", "transforming")} src/routes/order-${String(i).padStart(3, "0")}.tsx ${c("33", `${ms}ms`)}`,
		);
	}
	push("stderr", c("33", "warn  chunk checkout-3dsecure.js is 541.2 kB after minification"));
	push(
		"stderr",
		`${c("31;1", "error")} ${c("31", "ECONNRESET")} while pulling layer sha256:9c1d0e4f, retrying (attempt 2 of 5)`,
	);
	push(
		"stdout",
		`${c("38;5;114", "pushed")} registry.local:5001/storefront-api@sha256:4be71a09c3e2 ${c("2", "(212.6 MB)")}`,
	);
	push(
		"stdout",
		`${c("38;2;94;232;176", "scan")} 0 critical, 2 high, 11 medium ${c("2", "trivy 0.58.2")}`,
	);
	push("system", "healthcheck passed on 3 of 3 replicas (p95 41 ms)");
	for (let i = 0; i < 1600; i++) {
		push(
			i % 97 === 0 ? "stderr" : "stdout",
			`req ${String(10_000 + i)} GET /v2/orders/${900_000 + i * 7} 200 ${8 + ((i * 13) % 90)}ms`,
		);
	}
	return out;
})();

export const AREA_DATA = Array.from({ length: 48 }, (_, i) => ({
	t: `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 === 0 ? "00" : "30"}`,
	cpu: Math.round((22 + Math.sin(i / 4) * 12 + ((i * 7) % 9)) * 10) / 10,
	memory: Math.round((48 + Math.cos(i / 9) * 8 + ((i * 3) % 5)) * 10) / 10,
}));

export const SPARK = [12, 14, 13, 18, 17, 22, 21, 29, 26, 31, 38, 34, 41, 39, 47];

export const DEPLOYMENT_ROWS = [
	{
		id: "dpl_8fK2x",
		service: "storefront-api",
		env: "production",
		node: "fra-edge-01",
		status: "healthcheck",
		duration: 94_200,
		sha: "a41c9e7",
		at: "3 min ago",
	},
	{
		id: "dpl_7Qn0b",
		service: "ledger-worker",
		env: "staging",
		node: "kind-wcws-dev",
		status: "succeeded",
		duration: 171_300,
		sha: "02be58d",
		at: "41 min ago",
	},
	{
		id: "dpl_7Lm4c",
		service: "media-resizer",
		env: "production",
		node: "fra-edge-01",
		status: "rolled_back",
		duration: 66_800,
		sha: "f9d3317",
		at: "2 h ago",
	},
	{
		id: "dpl_7Hh9a",
		service: "storefront-api",
		env: "staging",
		node: "kind-wcws-dev",
		status: "failed",
		duration: 12_400,
		sha: "c0a77e1",
		at: "5 h ago",
	},
] as const;

export const COMBO_OPTIONS = [
	{ value: "fra-edge-01", label: "fra-edge-01", hint: "docker", keywords: ["frankfurt"] },
	{ value: "ams-edge-02", label: "ams-edge-02", hint: "docker", keywords: ["amsterdam"] },
	{
		value: "kind-wcws-dev",
		label: "kind-wcws-dev",
		hint: "kubernetes",
		keywords: ["kind", "local"],
	},
	{ value: "gke-prod-eu", label: "gke-prod-eu", hint: "kubernetes", keywords: ["google"] },
];

export const FEED = [
	{
		id: "1",
		title: "storefront-api deployed to production",
		detail: "a41c9e7 by Maren Okafor",
		time: "3m",
		tone: "accent",
		live: true,
	},
	{
		id: "2",
		title: "ledger-worker passed health check",
		detail: "3 of 3 replicas ready",
		time: "41m",
		tone: "success",
	},
	{
		id: "3",
		title: "media-resizer rolled back to rev 18",
		detail: "healthcheck failed after 30 s",
		time: "2h",
		tone: "warn",
	},
	{
		id: "4",
		title: "ams-edge-02 went offline",
		detail: "agent heartbeat missed 3 times",
		time: "4h",
		tone: "danger",
	},
	{
		id: "5",
		title: "Secret STRIPE_WEBHOOK_KEY revealed",
		detail: "Tomasz Brandt, audited",
		time: "6h",
		tone: "info",
	},
	{
		id: "6",
		title: "postgres-16 backup completed",
		detail: "1.84 GB to s3://halloran-backups",
		time: "9h",
		tone: "success",
	},
] as const;
