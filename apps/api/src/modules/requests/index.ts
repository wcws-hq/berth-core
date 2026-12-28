import { defineModule } from "../../module";
import { requestsRouter } from "./router";

export const module = defineModule({ name: "requests", router: requestsRouter });
