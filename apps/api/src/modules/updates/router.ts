import { node } from "@wcws/db";
import { AppError, ReleaseChannelSchema, SemverSchema, VERSION } from "@wcws/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { audit, operatorProcedure, router } from "../../trpc";
import { found } from "../../util";
import { tryGetGatewayHub } from "../gateway/hub";
import { buildAgentOverview, updateAgent } from "./agents";
import {
	availableUpdate,
	buildOverview,
	checkForUpdate,
	loadVerifiedRelease,
	requestControlUpdate,
	saveSettings,
} from "./service";

const SettingsInput = z
	.object({
		/** An https URL (`{channel}` allowed) or null to clear it. */
		manifestUrl: z.string().max(600).nullable().optional(),
		channel: ReleaseChannelSchema.optional(),
		autoCheck: z.boolean().optional(),
		autoAgents: z.boolean().optional(),
	})
	.strict();

export const updatesRouter = router({
	/** Everything the Updates page shows. Read-only: the cached release is verified again against the pinned keys. */
	status: operatorProcedure("platform", "read").query(({ ctx }) => buildOverview(ctx.deps)),

	/** For the sidebar badge: the newer release that is known, if any. */
	badge: operatorProcedure("platform", "read").query(({ ctx }) => availableUpdate(ctx.deps)),

	/** Fetch the manifest and its signature now (through the safe fetch), verify them, cache the result. */
	check: operatorProcedure("platform", "read")
		.meta({ rateLimit: { name: "updates.check", max: 6, windowSec: 600 } })
		.mutation(async ({ ctx }) => {
			try {
				const release = await checkForUpdate(ctx.deps);
				await audit.record(ctx, {
					action: "update.check",
					resourceType: "update",
					metadata: { version: release.manifest.version, channel: release.manifest.channel },
				});
			} catch (err) {
				await audit.record(ctx, {
					action: "update.check",
					resourceType: "update",
					metadata: { failed: true },
				});
				throw err;
			}
			return buildOverview(ctx.deps);
		}),

	/** Owners: where releases are published, the channel, the daily check. */
	saveSettings: operatorProcedure("platform", "update")
		.meta({ rateLimit: { name: "updates.settings", max: 20, windowSec: 600 } })
		.input(SettingsInput)
		.mutation(async ({ ctx, input }) => {
			const saved = await saveSettings(ctx.deps, input);
			await audit.record(ctx, {
				action: "update.configure",
				resourceType: "update",
				metadata: {
					channel: saved.channel,
					autoCheck: saved.autoCheck,
					autoAgents: saved.autoAgents,
					manifestUrl: input.manifestUrl === undefined ? undefined : (saved.manifestUrl ?? null),
				},
			});
			return buildOverview(ctx.deps);
		}),

	/**
	 * Owners: install the release the page shows. The caller names the version and manifest digest it reviewed, so a
	 * newer manifest cannot slip in between. The control plane only writes a small request file; the host updater
	 * downloads and verifies everything again and refuses anything not genuinely signed and newer.
	 */
	install: operatorProcedure("platform", "update")
		.meta({ rateLimit: { name: "updates.apply", max: 3, windowSec: 600 } })
		.input(z.object({ version: SemverSchema, manifestSha256: z.string().regex(/^[0-9a-f]{64}$/) }))
		.mutation(async ({ ctx, input }) => {
			const release = await loadVerifiedRelease(ctx.deps);
			if (
				!release ||
				release.manifest.version !== input.version ||
				release.sha256 !== input.manifestSha256
			) {
				throw new AppError(
					"CONFLICT",
					"The published release changed since you opened this page. Check again and review it.",
				);
			}
			const requested = await requestControlUpdate(ctx.deps, {
				userId: ctx.user.id,
				label: ctx.user.email,
			});
			await audit.record(ctx, {
				action: "update.apply",
				resourceType: "update",
				resourceId: requested.id,
				metadata: { from: VERSION, to: requested.version, manifestSha256: release.sha256 },
			});
			return requested;
		}),

	/** Per node: is the agent behind the release, and can it update itself? */
	agents: operatorProcedure("platform", "read").query(async ({ ctx }) => {
		const rows = await ctx.deps.db.select().from(node).where(ctx.repo.where(node));
		const hub = tryGetGatewayHub();
		return buildAgentOverview(ctx.deps, rows, (id) => hub?.isOnline(id) ?? false);
	}),

	/** Owners: send one node the signed `agent.update` command for the verified release. */
	updateAgent: operatorProcedure("platform", "update")
		.meta({ rateLimit: { name: "updates.agent", max: 10, windowSec: 600 } })
		.input(z.object({ id: z.string().min(1).max(64) }))
		.mutation(async ({ ctx, input }) => {
			const row = found(await ctx.repo.selectOne(node, eq(node.id, input.id)), "Node");
			const hub = tryGetGatewayHub();
			if (!hub) throw new AppError("AGENT_OFFLINE", "The agent gateway is not running.");
			await audit.record(ctx, {
				action: "update.agent",
				resourceType: "node",
				resourceId: row.id,
				resourceName: row.name,
				metadata: { from: row.agentVersion },
			});
			return updateAgent(ctx.deps, hub, row);
		}),
});
