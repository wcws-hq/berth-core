import { defineModule } from "../../module";
import { tagRouter } from "./router";

export const module = defineModule({ name: "tag", router: tagRouter });
