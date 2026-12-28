import { defineModule } from "../../module";
import { brandingRouter } from "./router";

export const module = defineModule({ name: "branding", router: brandingRouter });
