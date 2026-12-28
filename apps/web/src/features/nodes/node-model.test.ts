import { describe, expect, it } from "vitest";
import {
	findEnrolledNode,
	heartbeatLabel,
	joinCommands,
	lastSeenText,
	nodeFacts,
	prepareSummary,
	shellQuote,
	shellQuoteAlways,
	tokenCountdown,
} from "./node-model";

describe("joinCommands", () => {
	const opts = { kubeconfig: "", context: "" };

	it("builds the docker enrollment command", () => {
		expect(joinCommands("wcws_join_v1.aaa-aaa_a", "docker", opts)).toEqual({
			enroll: "WCWS_JOIN_TOKEN='wcws_join_v1.aaa-aaa_a' wcws-agent enroll --runtime docker",
			run: "wcws-agent run",
		});
	});

	it("adds kubeconfig and context for kubernetes, expanding ~ in the shell", () => {
		const { enroll } = joinCommands("tok", "kubernetes", {
			kubeconfig: "~/.kube/prod config",
			context: "prod-eu",
		});
		expect(enroll).toBe(
			"WCWS_JOIN_TOKEN='tok' wcws-agent enroll --runtime kubernetes --kubeconfig ~/'.kube/prod config' --context prod-eu",
		);
		expect(joinCommands("tok", "kubernetes", opts).enroll).toBe(
			"WCWS_JOIN_TOKEN='tok' wcws-agent enroll --runtime kubernetes --kubeconfig ~/.kube/config",
		);
	});

	it("single-quotes the token even when it looks plain, and escapes embedded quotes", () => {
		expect(joinCommands("it's", "docker", opts).enroll).toBe(
			`WCWS_JOIN_TOKEN='it'\\''s' wcws-agent enroll --runtime docker`,
		);
		expect(shellQuoteAlways("abc")).toBe("'abc'");
	});

	it("quotes anything a shell would interpret", () => {
		expect(shellQuote("plain-value_1.0")).toBe("plain-value_1.0");
		expect(shellQuote("a b")).toBe("'a b'");
		expect(shellQuote("it's $HOME; rm")).toBe(`'it'\\''s $HOME; rm'`);
	});
});

describe("labels", () => {
	const now = Date.parse("2026-02-01T12:00:00Z");

	it("describes heartbeat age", () => {
		expect(heartbeatLabel(null, now)).toBe("Never connected");
		expect(heartbeatLabel("2026-02-01T11:59:58Z", now)).toBe("just now");
		expect(heartbeatLabel("2026-02-01T11:59:30Z", now)).toBe("30s ago");
		expect(heartbeatLabel("2026-02-01T11:20:00Z", now)).toBe("40m ago");
		expect(heartbeatLabel("2026-01-30T12:00:00Z", now)).toBe("2d ago");
	});

	it("words the line under a server's title", () => {
		expect(lastSeenText("2026-02-01T11:59:48Z", now)).toBe("Last seen 12s ago");
		expect(lastSeenText("2026-02-01T11:20:00Z", now)).toBe("Last seen 40m ago");
		expect(lastSeenText(null, now)).toBe("Never connected");
	});

	it("counts down a join token and stops at expiry", () => {
		expect(tokenCountdown("2026-02-01T12:14:59Z", now)).toBe("14:59");
		expect(tokenCountdown("2026-02-01T11:59:00Z", now)).toBeNull();
	});

	it("keeps only well-typed node facts", () => {
		expect(nodeFacts({ os: "linux", cpus: 8, memoryMiB: "lots", arch: 4 })).toEqual({
			os: "linux",
			cpus: 8,
		});
	});

	it("summarises edge preparation", () => {
		expect(prepareSummary(null).failed).toBe(false);
		expect(prepareSummary({ ok: true, at: "", httpPort: 8088, httpsPort: 8443 }).text).toContain(
			"8088",
		);
		expect(
			prepareSummary({ ok: false, at: "", httpPort: 80, httpsPort: 443, error: "port 80 in use" }),
		).toEqual({ text: "port 80 in use", failed: true });
	});
});

describe("findEnrolledNode", () => {
	it("matches by name and ignores nodes created before the token", () => {
		const since = Date.parse("2026-02-01T12:00:00Z");
		const nodes = [
			{ name: "edge-1", createdAt: "2026-01-01T00:00:00Z" },
			{ name: "edge-1", createdAt: "2026-02-01T12:00:30Z" },
		];
		expect(findEnrolledNode(nodes, "edge-1", since)).toBe(nodes[1]);
		expect(findEnrolledNode(nodes, "other", since)).toBeUndefined();
		expect(findEnrolledNode([nodes[0] as (typeof nodes)[0]], "edge-1", since)).toBeUndefined();
	});
});
