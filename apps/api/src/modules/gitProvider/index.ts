import { defineModule } from "../../module";
import { gitProviderRouter } from "./router";

export const module = defineModule({ name: "gitProvider", router: gitProviderRouter });
