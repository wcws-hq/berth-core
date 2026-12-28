import { defineModule } from "../../module";
import { secretRouter } from "./router";

export const module = defineModule({ name: "secret", router: secretRouter });
