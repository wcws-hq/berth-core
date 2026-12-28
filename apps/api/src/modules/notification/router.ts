import { NOTIFICATION_DELIVERY_STATUSES } from "@wcws/shared";
import { z } from "zod";
import { PageInput } from "../../pagination";
import { orgProcedure, router } from "../../trpc";
import {
	ChannelCreateInput,
	ChannelUpdateInput,
	createChannel,
	createRule,
	deleteChannel,
	deleteRule,
	listChannels,
	listDeliveries,
	listRules,
	RuleCreateInput,
	RuleUpdateInput,
	testChannel,
	updateChannel,
	updateRule,
} from "./service";

const Id = z.string().min(1).max(64);

const channel = router({
	list: orgProcedure("notification", "read")
		.input(PageInput)
		.query(({ ctx, input }) => listChannels(ctx, input)),

	create: orgProcedure("notification", "create")
		.input(ChannelCreateInput)
		.mutation(({ ctx, input }) => createChannel(ctx, input)),

	update: orgProcedure("notification", "update")
		.input(ChannelUpdateInput)
		.mutation(({ ctx, input }) => updateChannel(ctx, input)),

	delete: orgProcedure("notification", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteChannel(ctx, input.id)),

	/** One real send through the provider, recorded in the delivery history. */
	test: orgProcedure("notification", "test")
		.meta({ rateLimit: { name: "notification.channel.test", max: 10, windowSec: 60 } })
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => testChannel(ctx, input.id)),
});

const rule = router({
	list: orgProcedure("notification", "read")
		.input(PageInput.extend({ channelId: Id.optional() }))
		.query(({ ctx, input }) => listRules(ctx, input)),

	create: orgProcedure("notification", "create")
		.input(RuleCreateInput)
		.mutation(({ ctx, input }) => createRule(ctx, input)),

	update: orgProcedure("notification", "update")
		.input(RuleUpdateInput)
		.mutation(({ ctx, input }) => updateRule(ctx, input)),

	delete: orgProcedure("notification", "delete")
		.input(z.object({ id: Id }))
		.mutation(({ ctx, input }) => deleteRule(ctx, input.id)),
});

const delivery = router({
	list: orgProcedure("notification", "read")
		.input(
			PageInput.extend({
				channelId: Id.optional(),
				status: z.enum(NOTIFICATION_DELIVERY_STATUSES).optional(),
			}),
		)
		.query(({ ctx, input }) => listDeliveries(ctx, input)),
});

export const notificationRouter = router({ channel, rule, delivery });
