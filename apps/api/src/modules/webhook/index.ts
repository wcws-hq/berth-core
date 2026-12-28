import { defineModule } from "../../module";
import { webhookRouter } from "./router";

export const module = defineModule({ name: "webhook", router: webhookRouter });

export { setDeployEngine } from "./engine-port";
export { mountWebhookRoutes } from "./http";
