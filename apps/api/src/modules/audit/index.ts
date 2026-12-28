import { defineModule } from "../../module";
import { auditRouter } from "./router";

export const module = defineModule({ name: "audit", router: auditRouter });
