import { defineModule } from "../../module";
import { mergeRouters } from "../../trpc";
import { serviceDeployRouter } from "../deploy/service-router";
import { serviceDnsRouter } from "../dnsProvider";
import { serviceImageScanRouter } from "../imageScan";
import { serviceImageUpdateRouter } from "../imageUpdate";
import { serviceCloneRouter } from "./clone";
import { serviceLogsRouter } from "./logs";
import { serviceMoveRouter } from "./move";
import { serviceRouter } from "./router";

export const module = defineModule({
	name: "service",
	router: mergeRouters(
		serviceRouter,
		serviceDeployRouter,
		serviceLogsRouter,
		serviceMoveRouter,
		serviceCloneRouter,
		serviceImageUpdateRouter,
		serviceImageScanRouter,
		serviceDnsRouter,
	),
});
