import { defineModule } from "../../module";
import { passwordResetRouter } from "./router";

export const module = defineModule({ name: "passwordReset", router: passwordResetRouter });
