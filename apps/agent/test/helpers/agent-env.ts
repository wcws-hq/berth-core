import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent, type AgentOptions } from "../../src/agent";
import { type AgentIdentity, loadIdentity } from "../../src/config";
import { enroll } from "../../src/enroll";
import { FakeRuntime } from "./fake-runtime";
import { FakeGateway, type GatewayOptions } from "./gateway";
import { FakeBuilder } from "./harness";

/** A real enrollment against a fake gateway, then a real Agent on top of a fake runtime. */
export class AgentEnv {
	readonly runtime = new FakeRuntime();
	readonly builder = new FakeBuilder();
	agent: Agent | null = null;
	running: Promise<void> | null = null;

	private constructor(
		readonly gateway: FakeGateway,
		readonly dataDir: string,
		readonly identity: AgentIdentity,
	) {}

	static async create(
		opts: { gateway?: GatewayOptions; enableBuild?: boolean } = {},
	): Promise<AgentEnv> {
		const gateway = await FakeGateway.start(opts.gateway);
		const dataDir = await mkdtemp(join(tmpdir(), "wcws-agent-e2e-"));
		await enroll({
			token: gateway.joinToken(),
			dataDir,
			runtime: "docker",
			enableBuild: opts.enableBuild ?? false,
			hostname: "e2e-node",
		});
		return new AgentEnv(gateway, dataDir, await loadIdentity(dataDir));
	}

	get agentId(): string {
		return this.identity.config.agentId;
	}

	start(overrides: Partial<AgentOptions> & { identity?: AgentIdentity } = {}): Agent {
		const agent = new Agent({
			identity: overrides.identity ?? this.identity,
			runtime: this.runtime,
			dataDir: this.dataDir,
			loadBuilder: async () => this.builder,
			heartbeatIntervalMs: 50,
			backoff: { baseMs: 10, capMs: 80, stableMs: 150 },
			...overrides,
		});
		this.agent = agent;
		this.running = agent.start();
		return agent;
	}

	async dispose(): Promise<void> {
		await this.agent?.stop();
		await this.running;
		await this.gateway.close();
		await rm(this.dataDir, { recursive: true, force: true });
	}
}
