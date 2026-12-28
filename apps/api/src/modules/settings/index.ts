import { defineModule } from "../../module";
import { settingsRouter } from "./router";

export const module = defineModule({ name: "settings", router: settingsRouter });
