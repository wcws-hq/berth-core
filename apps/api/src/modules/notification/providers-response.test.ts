import { afterEach, describe, expect, it } from "vitest";
import { setOutboundFetch } from "../../safe-fetch";
import { ChannelSettingsSchema } from "./channels";
import { type SendInput, sendNotification } from "./providers";

const message = { title: "t", text: "x", link: null, fields: {} };
const SLACK = "https://hooks.slack.com/services/T000/B000/SLACKSECRETXYZ12345";

const input = (settings: SendInput["settings"], allowPrivate = false): SendInput => ({
	settings,
	boundHost: new URL(
		"webhookUrl" in settings ? settings.webhookUrl : "url" in settings ? settings.url : "https://x",
	).host,
	allowPrivate,
	message,
	event: "test",
	deliveryId: "dlv_1",
	now: new Date(),
});

const answer = (status: number, body: string) =>
	setOutboundFetch(async () => ({ status, headers: {}, body }));

describe("what is kept of a failed answer", () => {
	afterEach(() => setOutboundFetch(null));

	it("keeps the status and at most 200 redacted characters of a public service's answer", async () => {
		answer(400, `invalid ${SLACK} ${"x".repeat(5000)}`);
		const out = await sendNotification(input({ kind: "slack", webhookUrl: SLACK }));
		if (out.ok) throw new Error("expected a failure");
		expect(out.error).toContain("HTTP 400");
		expect(out.error).not.toContain("SLACKSECRETXYZ12345");
		expect(out.error.length).toBeLessThanOrEqual("The service answered HTTP 400: ".length + 200);
	});

	it("keeps nothing of the answer when the channel may point at a private address", async () => {
		answer(500, "internal-admin-page: secret internal data");
		const settings = {
			kind: "webhook" as const,
			url: "http://192.168.1.10:8080/hook",
			secret: "a-long-enough-signing-secret",
		};
		const out = await sendNotification(input(settings, true));
		if (out.ok) throw new Error("expected a failure");
		expect(out.error).toBe("The service answered HTTP 500");
		expect(out.error).not.toContain("internal");
	});

	it("still shows a public self-hosted service's short answer while private targets are off", async () => {
		answer(500, "bad gateway");
		const settings = {
			kind: "webhook" as const,
			url: "https://hooks.example.com/hook",
			secret: "a-long-enough-signing-secret",
		};
		const out = await sendNotification(input(settings, false));
		if (out.ok) throw new Error("expected a failure");
		expect(out.error).toContain("bad gateway");
	});
});

describe("Teams webhook hosts", () => {
	const accepts = (webhookUrl: string) =>
		ChannelSettingsSchema.safeParse({ kind: "teams", webhookUrl }).success;

	it("accepts the hosts Microsoft documents", () => {
		for (const url of [
			"https://contoso.webhook.office.com/webhookb2/a/IncomingWebhook/b",
			"https://prod-12.westus.logic.azure.com:443/workflows/abc/triggers/manual/paths/invoke",
			"https://default1234.ab.environment.api.powerplatform.com/powerautomate/automations/direct/workflows/x",
			"https://outlook.office.com/webhook/abc/IncomingWebhook/def",
		]) {
			expect(accepts(url), url).toBe(true);
		}
	});

	it("refuses the rest of the Microsoft domains and look-alikes", () => {
		for (const url of [
			"https://www.microsoft.com/hook",
			"https://login.microsoft.com/hook",
			"https://sharepoint.office.com/hook",
			"https://office.com/hook",
			"https://evilwebhook.office.com.evil.example/hook",
			"https://tenant.powerplatform.com/hook",
			"http://contoso.webhook.office.com/hook",
		]) {
			expect(accepts(url), url).toBe(false);
		}
	});
});
