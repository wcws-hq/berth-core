import { defineModule } from "../../module";
import { metricsRouter } from "./router";

export const module = defineModule({ name: "metrics", router: metricsRouter });
