import type { ApiModule } from "../module";
import { module as audit } from "./audit";
import { module as autoscale } from "./autoscale";
import { module as backup } from "./backup";
import { module as branding } from "./branding";
import { module as certificate } from "./certificate";
import { module as compose } from "./compose";
import { module as database } from "./database";
import { module as deploy } from "./deploy";
import { module as deployment } from "./deployment";
import { module as dnsProvider } from "./dnsProvider";
import { module as environment } from "./environment";
import { module as githubApp } from "./githubApp";
import { module as gitProvider } from "./gitProvider";
import { module as logs } from "./logs";
import { module as me } from "./me";
import { module as metrics } from "./metrics";
import { module as node } from "./node";
import { module as notification } from "./notification";
import { module as org } from "./org";
import { module as passwordReset } from "./passwordReset";
import { module as platform } from "./platform";
import { module as project } from "./project";
import { module as registry } from "./registry";
import { module as requests } from "./requests";
import { module as role } from "./role";
import { module as schedule } from "./schedule";
import { module as secret } from "./secret";
import { module as service } from "./service";
import { module as settings } from "./settings";
import { module as setup } from "./setup";
import { module as sso } from "./sso";
import { module as system } from "./system";
import { module as tag } from "./tag";
import { module as template } from "./template";
import { module as updates } from "./updates";
import { module as upload } from "./upload";
import { module as uptime } from "./uptime";
import { module as webhook } from "./webhook";

/**
 * Every mounted module. To add one: create `modules/<name>/index.ts` exporting `module`
 * (built with `defineModule`) and append one import and one array entry here. `AppRouter` is
 * derived from this tuple, so nothing else needs editing.
 */
export const modules = [
	setup,
	me,
	org,
	passwordReset,
	role,
	project,
	tag,
	environment,
	service,
	compose,
	secret,
	audit,
	autoscale,
	settings,
	logs,
	registry,
	certificate,
	gitProvider,
	githubApp,
	webhook,
	node,
	metrics,
	requests,
	platform,
	deploy,
	dnsProvider,
	sso,
	branding,
	backup,
	database,
	template,
	deployment,
	notification,
	schedule,
	upload,
	updates,
	uptime,
	system,
] as const satisfies readonly ApiModule[];
