import { NOTIFICATION_CHANNEL_KINDS, NOTIFICATION_EVENTS } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	buildChannelPatch,
	buildChannelSettings,
	buildRuleInput,
	buildRulePatch,
	CHANNEL_KIND_INFO,
	type ChannelDto,
	type ChannelFormValues,
	channelServerErrors,
	channelToForm,
	credentialsToReenter,
	DELIVERY_STATUS,
	deliveryNote,
	EVENT_GROUPS,
	EVENT_INFO,
	emptyChannelForm,
	emptyRuleForm,
	eventLabel,
	eventsSummary,
	generateWebhookSecret,
	groupState,
	lastDeliveryInfo,
	portForEncryption,
	type RuleDto,
	ruleToForm,
	scopeSummary,
	testOutcome,
	thresholdSummary,
	toggleEvents,
	validateChannelForm,
	validateRuleForm,
} from "./notification-model";

const SLACK_URL = "https://hooks.slack.com/services/T000/B000/abcdef";
const TG_TOKEN = "123456:ABCdefGHIjklMNOpqrSTUvwxYZ_0123456789a";

const form = (patch: Partial<ChannelFormValues>): ChannelFormValues => ({
	...emptyChannelForm(patch.kind ?? "slack"),
	name: "Ops",
	...patch,
});

const channel = (patch: Partial<ChannelDto>): ChannelDto => ({
	id: "nch_1",
	name: "Ops",
	kind: "slack",
	enabled: true,
	host: "hooks.slack.com",
	settings: {},
	credentials: [],
	ruleCount: 0,
	lastDelivery: null,
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
	...patch,
});

const smtp = channel({
	kind: "email",
	host: "mail.example.com:587",
	settings: {
		host: "mail.example.com",
		port: 587,
		encryption: "starttls",
		username: "bot",
		from: "wcws@example.com",
		to: ["ops@example.com"],
	},
	credentials: ["password"],
});

const gotify = channel({
	kind: "gotify",
	host: "push.lan:8080",
	settings: { baseUrl: "http://push.lan:8080" },
	credentials: ["token"],
});

const hook = channel({
	kind: "webhook",
	host: "hooks.example.com",
	credentials: ["url", "secret"],
});

describe("event wording", () => {
	it("labels and describes every notification event", () => {
		for (const event of NOTIFICATION_EVENTS) {
			expect(EVENT_INFO[event].label, event).not.toBe("");
			expect(EVENT_INFO[event].description, event).not.toBe("");
			expect(eventLabel(event)).toBe(EVENT_INFO[event].label);
		}
	});

	it("places every event in exactly one group", () => {
		const grouped = EVENT_GROUPS.flatMap((g) => g.events);
		expect([...grouped].sort()).toEqual([...NOTIFICATION_EVENTS].sort());
		expect(new Set(grouped).size).toBe(grouped.length);
		expect(EVENT_GROUPS.map((g) => g.label)).toEqual([
			"Deployments",
			"Canary rollouts",
			"Backups",
			"Restores",
			"Scaling",
			"Nodes",
			"Services",
			"Schedules",
			"Certificates",
			"Uptime checks",
			"Cleanup",
			"Updates",
		]);
	});

	it("falls back to the raw name for events it does not know", () => {
		expect(eventLabel("test")).toBe("Test message");
		expect(eventLabel("something.new")).toBe("something.new");
	});

	it("toggles events and keeps the canonical order", () => {
		const added = toggleEvents(["node.online"], ["deployment.failed"], true);
		expect(added).toEqual(["deployment.failed", "node.online"]);
		expect(toggleEvents(added, ["node.online"], false)).toEqual(["deployment.failed"]);
		const nodes = EVENT_GROUPS.find((g) => g.id === "nodes");
		expect(nodes && groupState(["node.online"], nodes)).toBe("indeterminate");
		expect(nodes && groupState([], nodes)).toBe(false);
		expect(nodes && groupState(nodes.events, nodes)).toBe(true);
	});

	it("summarizes events in a few words", () => {
		expect(eventsSummary([])).toBe("No events");
		expect(eventsSummary(["backup.failed"])).toBe("Backup failed");
		expect(eventsSummary(["backup.failed", "restore.failed"])).toBe(
			"Backup failed and Restore failed",
		);
		expect(eventsSummary(["backup.failed", "restore.failed", "node.offline"])).toBe("3 events");
	});
});

describe("channel kinds", () => {
	it("describes all eight kinds and flags the self-hosted ones", () => {
		expect(Object.keys(CHANNEL_KIND_INFO).sort()).toEqual([...NOTIFICATION_CHANNEL_KINDS].sort());
		const selfHosted = NOTIFICATION_CHANNEL_KINDS.filter((k) => CHANNEL_KIND_INFO[k].selfHosted);
		expect(selfHosted.sort()).toEqual(["email", "gotify", "ntfy", "webhook"]);
	});

	it("starts ntfy on the public server and email on STARTTLS", () => {
		expect(emptyChannelForm("ntfy").baseUrl).toBe("https://ntfy.sh");
		expect(emptyChannelForm("email")).toMatchObject({ port: "587", encryption: "starttls" });
	});

	it("moves the port with the encryption only while it holds a stock value", () => {
		expect(portForEncryption("587", "tls")).toBe("465");
		expect(portForEncryption("", "none")).toBe("25");
		expect(portForEncryption("2525", "tls")).toBe("2525");
	});

	it("generates a long random hex secret", () => {
		const a = generateWebhookSecret();
		expect(a).toMatch(/^[0-9a-f]{64}$/);
		expect(generateWebhookSecret()).not.toBe(a);
		expect(generateWebhookSecret(new Uint8Array([0, 255, 16]))).toBe("00ff10");
	});
});

describe("validateChannelForm: provider webhooks", () => {
	it("accepts a Slack webhook and rejects other hosts and paths", () => {
		expect(validateChannelForm(form({ webhookUrl: SLACK_URL }))).toEqual({});
		expect(
			validateChannelForm(form({ webhookUrl: "https://example.com/services/x" })).webhookUrl,
		).toMatch(/not a Slack webhook/);
		expect(
			validateChannelForm(form({ webhookUrl: "https://hooks.slack.com/other/x" })).webhookUrl,
		).toMatch(/Slack/);
		expect(
			validateChannelForm(form({ webhookUrl: "http://hooks.slack.com/services/x" })).webhookUrl,
		).toMatch(/Slack/);
		expect(validateChannelForm(form({ webhookUrl: "not a url" })).webhookUrl).toMatch(
			/http or https/,
		);
	});

	it("checks Discord and Teams hosts", () => {
		const discord = (webhookUrl: string) =>
			validateChannelForm(form({ kind: "discord", webhookUrl }));
		expect(discord("https://discord.com/api/webhooks/1/abc")).toEqual({});
		expect(discord("https://discordapp.com/api/webhooks/1/abc")).toEqual({});
		expect(discord("https://discord.com/other").webhookUrl).toMatch(/Discord/);
		const teams = (webhookUrl: string) => validateChannelForm(form({ kind: "teams", webhookUrl }));
		expect(teams("https://acme.webhook.office.com/webhookb2/abc")).toEqual({});
		expect(teams("https://prod-12.westeurope.logic.azure.com/workflows/abc")).toEqual({});
		expect(teams("https://evil.example.com/x").webhookUrl).toMatch(/Microsoft Teams/);
	});

	it("refuses credentials inside the URL and requires the URL on create only", () => {
		expect(
			validateChannelForm(form({ webhookUrl: "https://user:pw@hooks.slack.com/services/x" }))
				.webhookUrl,
		).toMatch(/username or password/);
		expect(validateChannelForm(form({ webhookUrl: "" })).webhookUrl).toMatch(
			/Paste the webhook URL/,
		);
		expect(validateChannelForm(form({ webhookUrl: "" }), channel({}))).toEqual({});
	});

	it("validates Telegram token and chat id", () => {
		expect(
			validateChannelForm(form({ kind: "telegram", botToken: TG_TOKEN, chatId: "-1001234" })),
		).toEqual({});
		expect(
			validateChannelForm(form({ kind: "telegram", botToken: TG_TOKEN, chatId: "@ops_alerts" })),
		).toEqual({});
		const bad = validateChannelForm(form({ kind: "telegram", botToken: "abc", chatId: "ops" }));
		expect(Object.keys(bad).sort()).toEqual(["botToken", "chatId"]);
	});
});

describe("validateChannelForm: self-hosted kinds", () => {
	const mail = (patch: Partial<ChannelFormValues> = {}) =>
		form({
			kind: "email",
			host: "mail.example.com",
			from: "wcws@example.com",
			recipients: ["ops@example.com"],
			...patch,
		});

	it("accepts a complete email channel", () => {
		expect(validateChannelForm(mail())).toEqual({});
	});

	it("checks host, port, addresses and the recipient limit", () => {
		expect(validateChannelForm(mail({ host: "bad host" })).host).toBeDefined();
		expect(validateChannelForm(mail({ port: "70000" })).port).toBeDefined();
		expect(validateChannelForm(mail({ from: "nope" })).from).toBeDefined();
		expect(validateChannelForm(mail({ recipients: ["", " "] })).recipients).toMatch(/at least one/);
		expect(validateChannelForm(mail({ recipients: ["ops@example.com", "x"] })).recipients).toMatch(
			/"x"/,
		);
		const eleven = Array.from({ length: 11 }, (_, i) => `u${i}@example.com`);
		expect(validateChannelForm(mail({ recipients: eleven })).recipients).toMatch(/At most 10/);
	});

	it("needs an explicit acknowledgement to send without encryption", () => {
		expect(validateChannelForm(mail({ encryption: "none" })).allowInsecure).toBeDefined();
		expect(validateChannelForm(mail({ encryption: "none", allowInsecure: true }))).toEqual({});
	});

	it("validates Gotify, ntfy and webhook fields", () => {
		const gotifyForm = (patch: Partial<ChannelFormValues>) =>
			form({ kind: "gotify", baseUrl: "http://push.lan:8080", token: "abcdef", ...patch });
		expect(validateChannelForm(gotifyForm({}))).toEqual({});
		expect(validateChannelForm(gotifyForm({ baseUrl: "http://push.lan?x=1" })).baseUrl).toMatch(
			/query/,
		);
		expect(validateChannelForm(gotifyForm({ token: "abc" })).token).toBeDefined();
		const ntfyForm = (patch: Partial<ChannelFormValues>) =>
			form({ kind: "ntfy", topic: "alerts", ...patch });
		expect(validateChannelForm(ntfyForm({}))).toEqual({});
		expect(validateChannelForm(ntfyForm({ topic: "has space" })).topic).toBeDefined();
		expect(validateChannelForm(ntfyForm({ baseUrl: "" })).baseUrl).toBeDefined();
		const hookForm = (patch: Partial<ChannelFormValues>) =>
			form({
				kind: "webhook",
				url: "https://hooks.example.com/in",
				secret: "x".repeat(16),
				...patch,
			});
		expect(validateChannelForm(hookForm({}))).toEqual({});
		expect(validateChannelForm(hookForm({ secret: "short" })).secret).toMatch(/16/);
		expect(validateChannelForm(hookForm({ url: "ftp://x" })).url).toBeDefined();
	});
});

describe("bound credentials on edit", () => {
	it("requires the password again when the SMTP host or port changes", () => {
		const base = channelToForm(smtp);
		expect(credentialsToReenter(base, smtp)).toEqual([]);
		const moved = { ...base, host: "smtp.other.com" };
		expect(credentialsToReenter(moved, smtp)).toEqual(["password"]);
		expect(validateChannelForm(moved, smtp).password).toMatch(/again/);
		expect(validateChannelForm({ ...moved, password: "new" }, smtp)).toEqual({});
		expect(validateChannelForm({ ...moved, clearPassword: true }, smtp)).toEqual({});
		expect(credentialsToReenter({ ...base, port: "2525" }, smtp)).toEqual(["password"]);
	});

	it("does not ask for the password when switching to no encryption", () => {
		const values = {
			...channelToForm(smtp),
			host: "smtp.other.com",
			encryption: "none" as const,
			allowInsecure: true,
		};
		expect(credentialsToReenter(values, smtp)).toEqual([]);
		expect(validateChannelForm(values, smtp)).toEqual({});
	});

	it("requires the Gotify token and the webhook secret when their host changes", () => {
		const g = { ...channelToForm(gotify), baseUrl: "https://gotify.example.com" };
		expect(validateChannelForm(g, gotify).token).toMatch(/again/);
		expect(validateChannelForm({ ...g, token: "abcdef" }, gotify)).toEqual({});
		const same = { ...channelToForm(gotify), baseUrl: "http://push.lan:8080/" };
		expect(validateChannelForm(same, gotify)).toEqual({});
		const w = { ...channelToForm(hook), url: "https://elsewhere.example.com/in" };
		expect(validateChannelForm(w, hook).secret).toMatch(/signing secret/);
		expect(validateChannelForm({ ...w, secret: "y".repeat(20) }, hook)).toEqual({});
		const sameHost = { ...channelToForm(hook), url: "https://hooks.example.com/other" };
		expect(validateChannelForm(sameHost, hook)).toEqual({});
	});

	it("asks for nothing when no credential is stored", () => {
		const bare = { ...gotify, credentials: [] };
		expect(
			credentialsToReenter({ ...channelToForm(bare), baseUrl: "https://new.example.com" }, bare),
		).toEqual([]);
	});
});

describe("buildChannelSettings", () => {
	it("builds the settings of each provider", () => {
		expect(buildChannelSettings(form({ webhookUrl: ` ${SLACK_URL} ` }))).toEqual({
			kind: "slack",
			webhookUrl: SLACK_URL,
		});
		expect(
			buildChannelSettings(form({ kind: "telegram", botToken: ` ${TG_TOKEN}`, chatId: " -42 " })),
		).toEqual({
			kind: "telegram",
			botToken: TG_TOKEN,
			chatId: "-42",
		});
		expect(buildChannelSettings(form({ kind: "ntfy", topic: " alerts ", token: "" }))).toEqual({
			kind: "ntfy",
			baseUrl: "https://ntfy.sh",
			topic: "alerts",
		});
		expect(
			buildChannelSettings(
				form({ kind: "webhook", url: "https://h.example.com/in", secret: "s".repeat(20) }),
			),
		).toEqual({ kind: "webhook", url: "https://h.example.com/in", secret: "s".repeat(20) });
	});

	it("builds email with trimmed recipients and lowercase host", () => {
		const settings = buildChannelSettings(
			form({
				kind: "email",
				host: " Mail.Example.com ",
				port: "465",
				encryption: "tls",
				username: " bot ",
				password: "pw",
				from: "wcws@example.com",
				recipients: [" a@example.com ", "", "b@example.com"],
			}),
		);
		expect(settings).toEqual({
			kind: "email",
			host: "mail.example.com",
			port: 465,
			encryption: "tls",
			username: "bot",
			password: "pw",
			from: "wcws@example.com",
			to: ["a@example.com", "b@example.com"],
		});
	});

	it("drops the password and sets the opt-in when sending without encryption", () => {
		const settings = buildChannelSettings(
			form({
				kind: "email",
				host: "relay.lan",
				port: "25",
				encryption: "none",
				allowInsecure: true,
				password: "left over",
				from: "a@example.com",
				recipients: ["b@example.com"],
			}),
		);
		expect(settings).toMatchObject({ allowInsecure: true });
		expect(settings).not.toHaveProperty("password");
	});
});

describe("buildChannelPatch", () => {
	it("sends nothing when nothing changed", () => {
		expect(buildChannelPatch(smtp, channelToForm(smtp))).toEqual({});
		expect(buildChannelPatch(gotify, channelToForm(gotify))).toEqual({});
		expect(buildChannelPatch(hook, channelToForm(hook))).toEqual({});
	});

	it("sends only the changed fields and the kind", () => {
		const values = { ...channelToForm(smtp), name: " Mail ", from: "alerts@example.com" };
		expect(buildChannelPatch(smtp, values)).toEqual({
			name: "Mail",
			settings: { kind: "email", from: "alerts@example.com" },
		});
	});

	it("sends typed credentials and leaves untouched ones out", () => {
		expect(buildChannelPatch(smtp, { ...channelToForm(smtp), password: "new" })).toEqual({
			settings: { kind: "email", password: "new" },
		});
		expect(buildChannelPatch(gotify, { ...channelToForm(gotify), token: "rotated" })).toEqual({
			settings: { kind: "gotify", token: "rotated" },
		});
		expect(buildChannelPatch(hook, { ...channelToForm(hook), secret: "z".repeat(32) })).toEqual({
			settings: { kind: "webhook", secret: "z".repeat(32) },
		});
	});

	it("removes an optional credential with an empty string", () => {
		expect(buildChannelPatch(smtp, { ...channelToForm(smtp), clearPassword: true })).toEqual({
			settings: { kind: "email", password: "" },
		});
		const ntfy = channel({
			kind: "ntfy",
			host: "ntfy.sh",
			settings: { baseUrl: "https://ntfy.sh", topic: "ops" },
			credentials: ["token"],
		});
		expect(buildChannelPatch(ntfy, { ...channelToForm(ntfy), clearToken: true })).toEqual({
			settings: { kind: "ntfy", token: "" },
		});
		const noToken = { ...ntfy, credentials: [] };
		expect(buildChannelPatch(noToken, { ...channelToForm(noToken), clearToken: true })).toEqual({});
	});

	it("clears the stored password when the channel moves to no encryption", () => {
		const values = {
			...channelToForm(smtp),
			encryption: "none" as const,
			allowInsecure: true,
			port: "25",
		};
		expect(buildChannelPatch(smtp, values)).toEqual({
			settings: { kind: "email", encryption: "none", allowInsecure: true, port: 25, password: "" },
		});
	});

	it("compares base URLs the way the API stores them", () => {
		const trailing = { ...channelToForm(gotify), baseUrl: "http://push.lan:8080//" };
		expect(buildChannelPatch(gotify, trailing)).toEqual({});
	});

	it("never carries a webhook URL unless one was typed", () => {
		const typed = {
			...channelToForm(hook),
			url: "https://hooks.example.com/new",
			secret: "q".repeat(20),
		};
		expect(buildChannelPatch(hook, typed)).toEqual({
			settings: { kind: "webhook", url: "https://hooks.example.com/new", secret: "q".repeat(20) },
		});
	});
});

describe("channelServerErrors", () => {
	it("maps settings paths to form fields", () => {
		expect(
			channelServerErrors({
				name: "Name is taken.",
				"settings.webhookUrl": "That is not a Slack webhook URL.",
				"settings.to.2": "Invalid email address",
				"settings.allowInsecure": "Sending without TLS needs an explicit opt-in.",
				"settings.mystery": "Odd",
				"": "Something broke",
			}),
		).toEqual({
			name: "Name is taken.",
			webhookUrl: "That is not a Slack webhook URL.",
			recipients: "Invalid email address",
			allowInsecure: "Sending without TLS needs an explicit opt-in.",
			"": "Odd",
		});
	});
});

describe("rule form", () => {
	const valid = () => ({
		...emptyRuleForm(),
		name: "Failures",
		events: ["deployment.failed" as const],
	});

	it("requires a name and at least one event", () => {
		const errors = validateRuleForm(emptyRuleForm());
		expect(Object.keys(errors).sort()).toEqual(["events", "name"]);
		expect(validateRuleForm(valid())).toEqual({});
	});

	it("treats an empty selection in Selected mode as invalid", () => {
		expect(validateRuleForm({ ...valid(), scopeMode: "selected" }).scope).toMatch(
			/at least one project or service/,
		);
		expect(validateRuleForm({ ...valid(), scopeMode: "selected", serviceIds: ["svc_1"] })).toEqual(
			{},
		);
	});

	it("shows threshold rules only for the resource event", () => {
		expect(validateRuleForm({ ...valid(), cpu: "", memory: "", disk: "" })).toEqual({});
		const node = { ...valid(), events: ["node.resource_threshold" as const] };
		expect(validateRuleForm(node)).toEqual({});
		expect(validateRuleForm({ ...node, cpu: "", memory: "", disk: "" }).thresholds).toMatch(
			/at least one/,
		);
		expect(validateRuleForm({ ...node, cpu: "101" }).cpu).toBeDefined();
		expect(validateRuleForm({ ...node, memory: "0" }).memory).toBeDefined();
		expect(validateRuleForm({ ...node, disk: "9.5" }).disk).toBeDefined();
		expect(validateRuleForm({ ...node, minutes: "0" }).minutes).toBeDefined();
		expect(validateRuleForm({ ...node, minutes: "1441" }).minutes).toBeDefined();
		expect(validateRuleForm({ ...node, cpu: "", memory: "80", disk: "" })).toEqual({});
	});

	it("builds the API input with canonical events, scope and thresholds", () => {
		const input = buildRuleInput({
			...emptyRuleForm(),
			name: " Nodes ",
			events: ["node.resource_threshold", "node.offline"],
			cpu: "85",
			memory: "",
			disk: "90",
			minutes: "15",
		});
		expect(input).toEqual({
			name: "Nodes",
			events: ["node.offline", "node.resource_threshold"],
			scope: { projectIds: [], serviceIds: [] },
			thresholds: { cpuPercent: 85, memoryPercent: null, diskPercent: 90, minutes: 15 },
			enabled: true,
		});
		expect(
			buildRuleInput({ ...valid(), scopeMode: "selected", projectIds: ["prj_1"] }).thresholds,
		).toBeNull();
		expect(buildRuleInput({ ...valid(), scopeMode: "all", projectIds: ["prj_1"] }).scope).toEqual({
			projectIds: [],
			serviceIds: [],
		});
	});

	const rule: RuleDto = {
		id: "nrl_1",
		channelId: "nch_1",
		name: "Failures",
		events: ["deployment.failed"],
		scope: { projectIds: ["prj_1"], serviceIds: [] },
		thresholds: null,
		enabled: true,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
	};

	it("round-trips a stored rule and patches only differences", () => {
		const values = ruleToForm(rule);
		expect(values).toMatchObject({
			scopeMode: "selected",
			projectIds: ["prj_1"],
			cpu: "90",
			minutes: "10",
		});
		expect(buildRulePatch(rule, values)).toEqual({});
		expect(buildRulePatch(rule, { ...values, name: "Renamed", enabled: false })).toEqual({
			name: "Renamed",
			enabled: false,
		});
		expect(buildRulePatch(rule, { ...values, scopeMode: "all" })).toEqual({
			scope: { projectIds: [], serviceIds: [] },
		});
	});

	it("reads stored thresholds back into the form", () => {
		const stored: RuleDto = {
			...rule,
			events: ["node.resource_threshold"],
			thresholds: { cpuPercent: 75, memoryPercent: null, diskPercent: null, minutes: 5 },
		};
		const values = ruleToForm(stored);
		expect(values).toMatchObject({
			cpu: "75",
			memory: "",
			disk: "",
			minutes: "5",
			scopeMode: "selected",
		});
		expect(buildRulePatch(stored, values)).toEqual({});
		expect(buildRulePatch(stored, { ...values, minutes: "20" })).toEqual({
			thresholds: { cpuPercent: 75, memoryPercent: null, diskPercent: null, minutes: 20 },
		});
	});
});

describe("summaries and delivery presentation", () => {
	it("describes a scope in words", () => {
		expect(scopeSummary({ projectIds: [], serviceIds: [] })).toBe("All projects and services");
		expect(scopeSummary({ projectIds: ["a"], serviceIds: [] })).toBe("1 project");
		expect(scopeSummary({ projectIds: ["a", "b", "c"], serviceIds: ["s"] })).toBe(
			"3 projects; 1 service",
		);
		const names = {
			projects: new Map([
				["a", "Acme"],
				["b", "Blog"],
			]),
			services: new Map([["s", "api"]]),
		};
		expect(scopeSummary({ projectIds: ["a", "b"], serviceIds: ["s"] }, names)).toBe(
			"Projects Acme and Blog; Service api",
		);
	});

	it("describes thresholds", () => {
		expect(
			thresholdSummary({ cpuPercent: 90, memoryPercent: null, diskPercent: 85, minutes: 10 }),
		).toBe("CPU 90%, disk 85% for 10 min");
	});

	it("presents each delivery status", () => {
		expect(DELIVERY_STATUS.failed).toEqual({ label: "Failed", tone: "danger", live: false });
		expect(DELIVERY_STATUS.sending.live).toBe(true);
		expect(lastDeliveryInfo(null)).toEqual({
			tone: "muted",
			label: "No deliveries yet",
			live: false,
		});
		expect(lastDeliveryInfo({ status: "succeeded", at: "2026-01-01T00:00:00Z" }).tone).toBe(
			"success",
		);
		expect(deliveryNote({ status: "failed", attempts: 3, error: "HTTP 500" })).toBe("HTTP 500");
		expect(deliveryNote({ status: "pending", attempts: 1, error: null })).toBe("Waiting to retry.");
		expect(deliveryNote({ status: "succeeded", attempts: 1, error: null })).toBeNull();
	});

	it("turns a test result into an inline message", () => {
		expect(testOutcome({ ok: true, error: null })).toEqual({
			ok: true,
			message: "The test message was delivered.",
		});
		expect(testOutcome({ ok: false, error: "HTTP 404 from the provider" })).toEqual({
			ok: false,
			message: "HTTP 404 from the provider",
		});
		expect(testOutcome({ ok: false, error: null }).message).toMatch(/did not accept/);
	});
});
