import { createHmac } from "node:crypto";
import type { DeployEngine, DeployTrigger } from "@wcws/shared";
import type { OutboundFetch, SafeRequest, SafeResponse } from "../src/safe-fetch";

export type RecordedRequest = { url: string; headers: Record<string, string> };
export type FakeProviderApi = { fetcher: OutboundFetch; requests: RecordedRequest[] };

/**
 * Stand-in for the Git hosts' HTTP APIs, installed through `setOutboundFetch`. Tokens containing
 * "bad" get a 401. `/user` answers for every kind; GitHub and GitLab also serve repositories and
 * branches in pages of any size over a fixed 5-item catalogue.
 */
export function fakeProviderApi(): FakeProviderApi {
	const requests: RecordedRequest[] = [];
	const json = (
		status: number,
		body: unknown,
		headers: SafeResponse["headers"] = {},
	): SafeResponse => ({
		status,
		headers,
		body: JSON.stringify(body),
	});
	const catalogue = Array.from({ length: 5 }, (_, i) => `repo-${i + 1}`);
	const page = <T>(items: T[], url: URL, sizeParam: string): { slice: T[]; more: boolean } => {
		const size = Number(url.searchParams.get(sizeParam) ?? "30");
		const n = Number(url.searchParams.get("page") ?? "1");
		const slice = items.slice((n - 1) * size, n * size);
		return { slice, more: n * size < items.length };
	};

	const fetcher: OutboundFetch = async (req: SafeRequest) => {
		const headers = Object.fromEntries(
			Object.entries(req.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
		);
		requests.push({ url: req.url.toString(), headers });
		const auth = Object.values(headers).join(" ");
		if (auth.includes("bad")) return json(401, { message: "Bad credentials" });
		const { pathname } = req.url;
		const link = (more: boolean) => (more ? { link: '<https://next>; rel="next"' } : {});
		if (pathname.endsWith("/user")) {
			return json(200, { login: "octo", username: "octo" });
		}
		if (pathname.endsWith("/user/repos")) {
			const { slice, more } = page(catalogue, req.url, "per_page");
			return json(
				200,
				slice.map((name) => ({
					full_name: `acme/${name}`,
					clone_url: `https://github.com/acme/${name}.git`,
					default_branch: "main",
					private: false,
				})),
				link(more),
			);
		}
		if (pathname.endsWith("/projects")) {
			const { slice, more } = page(catalogue, req.url, "per_page");
			return json(
				200,
				slice.map((name) => ({
					path_with_namespace: `acme/${name}`,
					http_url_to_repo: `https://gitlab.com/acme/${name}.git`,
					default_branch: "main",
					visibility: "private",
				})),
				link(more),
			);
		}
		if (pathname.endsWith("/branches") || pathname.endsWith("/repository/branches")) {
			const { slice, more } = page(["main", "develop", "release"], req.url, "per_page");
			return json(
				200,
				slice.map((name) => ({ name, protected: name === "main" })),
				link(more),
			);
		}
		if (req.url.protocol === "https:" && pathname === "/") return json(200, {});
		return json(404, {});
	};
	return { fetcher, requests };
}

export type EngineCall =
	| { op: "deploy"; serviceId: string; trigger: DeployTrigger }
	| {
			op: "deployPreview";
			serviceId: string;
			pullRequest: number;
			ref: string;
			commit?: string;
			trigger: DeployTrigger;
	  }
	| { op: "removePreview"; serviceId: string; pullRequest: number };

/** Records every call the webhook handler makes. `failFor` makes deploy/preview calls for those services throw. */
export function recordingEngine(failFor: ReadonlySet<string> = new Set()): {
	engine: DeployEngine;
	calls: EngineCall[];
	failFor: Set<string>;
} {
	const calls: EngineCall[] = [];
	const failing = new Set(failFor);
	let counter = 0;
	const unused = async (): Promise<never> => {
		throw new Error("not used by webhooks");
	};
	const engine: DeployEngine = {
		async deploy(input) {
			if (failing.has(input.serviceId)) throw new Error("engine exploded");
			calls.push({ op: "deploy", ...input });
			return { deploymentId: `dep_${++counter}` };
		},
		async deployPreview(input) {
			if (failing.has(input.serviceId)) throw new Error("engine exploded");
			calls.push({ op: "deployPreview", ...input });
			return {
				deploymentId: `dep_${++counter}`,
				serviceId: `${input.serviceId}-pr${input.pullRequest}`,
			};
		},
		async removePreview(input) {
			calls.push({ op: "removePreview", ...input });
		},
		rollback: unused,
		restart: unused,
		stop: unused,
		start: unused,
		teardown: unused,
		cancel: unused,
	};
	return { engine, calls, failFor: failing };
}

export const hmacSha256 = (secret: string, body: string): string =>
	createHmac("sha256", secret).update(body).digest("hex");
