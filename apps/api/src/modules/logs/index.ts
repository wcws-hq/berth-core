import { defineModule } from "../../module";
import { logsRouter } from "./router";

export const module = defineModule({ name: "logs", router: logsRouter });
