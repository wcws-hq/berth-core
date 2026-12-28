import { defineModule } from "../../module";
import { githubAppRouter } from "./router";

export const module = defineModule({ name: "githubApp", router: githubAppRouter });

export { mountGithubAppRoutes } from "./http";
