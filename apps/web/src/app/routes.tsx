/**
 * Route table for Berth. This file is the single source of truth for URLs.
 *
 * Public (no session required)
 *   /sign-in                          email + password, passkey, TOTP / recovery-code step
 *   /setup                            first-run wizard (token arrives in the URL fragment)
 *   /reset-password                   choose a new password with a one-time link (token arrives in the URL fragment)
 *   /invite/:invitationId             organization invitation: register or sign in, then accept
 *   /_design                          component gallery, development builds only
 *   /status/:slug                     a published status page, no session and no app shell
 *
 * Authenticated (inside the app shell: sidebar, topbar, command palette)
 *   /                                 redirects to /overview
 *   /overview                         platform summary, resource charts, recent deployments
 *   /projects                         projects and environments
 *   /projects/:projectId/compose/:stackId   one compose stack: services, source, environment, redeploy
 *   /deployments, /deployments/:deploymentId   org-wide deployment history, and one deployment's pipeline and log
 *   /new, /new/git, /new/image, /new/database   the guided create flow: pick what to create, then one configure page
 *   /new/progress/:serviceId          live progress of the deployment the flow started
 *   /templates, /templates/:templateId   one-click template catalog and its detail with deploy
 *   /nodes, /nodes/:nodeId            servers and Kubernetes clusters, and one server's detail
 *   /databases, /databases/:databaseId   databases with connection details and backups
 *   /backups                          destinations, schedules, runs and restore
 *   /schedules                        cron jobs of every service, and their recent runs
 *   /logs                             logs of any service: pick one, then search and follow its output
 *   /audit                            hash-chained audit log
 *   /platform-logs                    live control plane logs
 *   /help                             help landing: search, getting started checklist, the three sections
 *   /help/:section, /help/:section/:slug   the guides of one section, and one guide
 *   /settings                         redirects to the first settings tab the caller can use
 *   /settings/organization|members|roles|policy|sso|api-keys|registries|certificates|dns-providers|git-providers|uploads|notifications|branding|web-server|updates|security
 *
 *   *                                 404
 *
 * Adding a data page: add a route below for its sidebar entry and give it a `handle` (`crumb` feeds the topbar
 * breadcrumbs, `section` ties it to the sidebar); the route table test fails for a sidebar entry without a route.
 * Nested detail routes (for example /projects/:projectId) go in the section's `children`.
 */
import type { ComponentType } from "react";
import {
	createBrowserRouter,
	Navigate,
	Outlet,
	type RouteObject,
	ScrollRestoration,
} from "react-router";
import { BootScreen, RedirectIfAuthenticated, RequireAuth } from "@/auth/guard";
import { Providers } from "./providers";
import type { RouteHandle } from "./route-handle";
import { RouteErrorBoundary } from "./shell/ErrorBoundary";
import { NotFoundState } from "./shell/NotFound";

type RouteComponent = ComponentType;

function Root() {
	return (
		<Providers>
			<Outlet />
			<ScrollRestoration />
		</Providers>
	);
}

/** Projects (with environments, services, service creation) and secrets. Kept first: nav order. */
const projectRoutes: RouteObject[] = [
	{
		path: "projects",
		handle: { crumb: "Projects", section: "projects" } satisfies RouteHandle,
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/projects/ProjectsPage")).ProjectsPage,
				}),
			},
			{
				path: ":projectId",
				lazy: async () => ({
					Component: (await import("@/features/projects/ProjectPage")).ProjectPage,
				}),
			},
			{
				path: ":projectId/services/new",
				lazy: async () => ({
					Component: (await import("@/features/services/CreateServicePage")).CreateServicePage,
				}),
			},
			{
				path: ":projectId/compose/new",
				lazy: async () => ({
					Component: (await import("@/features/compose/NewComposePage")).NewComposePage,
				}),
			},
			{
				path: ":projectId/compose/:stackId",
				lazy: async () => ({
					Component: (await import("@/features/compose/StackPage")).StackPage,
				}),
			},
			{
				path: ":projectId/services/:serviceId",
				lazy: async () => ({
					Component: (await import("@/features/services/ServicePage")).ServicePage,
				}),
			},
		],
	},
	{
		path: "secrets",
		handle: { crumb: "Secrets", section: "secrets" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/secrets/SecretsPage")).SecretsPage,
		}),
	},
];

const settingsChild = (
	path: string,
	crumb: string,
	page: () => Promise<RouteComponent>,
): RouteObject => ({
	path,
	handle: { crumb } satisfies RouteHandle,
	lazy: async () => ({ Component: await page() }),
});

/** Audit, platform logs and settings. */
const adminRoutes: RouteObject[] = [
	{
		path: "audit",
		handle: { crumb: "Audit", section: "audit" } satisfies RouteHandle,
		lazy: async () => ({ Component: (await import("@/features/audit/AuditPage")).AuditPage }),
	},
	{
		path: "platform-logs",
		handle: { crumb: "Platform logs", section: "platform-logs" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/platform-logs/PlatformLogsPage")).PlatformLogsPage,
		}),
	},
	{
		path: "settings",
		handle: { crumb: "Settings", section: "settings" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/settings/SettingsLayout")).SettingsLayout,
		}),
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/settings/SettingsLayout")).SettingsIndex,
				}),
			},
			settingsChild(
				"organization",
				"Organization",
				async () => (await import("@/features/settings/OrganizationPage")).OrganizationPage,
			),
			settingsChild(
				"members",
				"Members",
				async () => (await import("@/features/settings/MembersPage")).MembersPage,
			),
			settingsChild(
				"roles",
				"Roles",
				async () => (await import("@/features/settings/RolesPage")).RolesPage,
			),
			settingsChild(
				"policy",
				"Policy",
				async () => (await import("@/features/settings/PolicyPage")).PolicyPage,
			),
			settingsChild(
				"sso",
				"Single sign-on",
				async () => (await import("@/features/sso/SsoPage")).SsoPage,
			),
			settingsChild(
				"api-keys",
				"API keys",
				async () => (await import("@/features/settings/ApiKeysPage")).ApiKeysPage,
			),
			settingsChild(
				"registries",
				"Registries",
				async () => (await import("@/features/integrations/RegistriesPage")).RegistriesPage,
			),
			settingsChild(
				"certificates",
				"Certificates",
				async () => (await import("@/features/certificates/CertificatesPage")).CertificatesPage,
			),
			settingsChild(
				"dns-providers",
				"DNS providers",
				async () => (await import("@/features/dns-providers/DnsProvidersPage")).DnsProvidersPage,
			),
			settingsChild(
				"git-providers",
				"Git providers",
				async () => (await import("@/features/integrations/GitProvidersPage")).GitProvidersPage,
			),
			settingsChild(
				"uploads",
				"Uploads",
				async () => (await import("@/features/uploads/UploadsPage")).UploadsPage,
			),
			settingsChild(
				"notifications",
				"Notifications",
				async () => (await import("@/features/notifications/NotificationsPage")).NotificationsPage,
			),
			settingsChild(
				"branding",
				"Branding",
				async () => (await import("@/features/branding/BrandingPage")).BrandingPage,
			),
			settingsChild(
				"web-server",
				"Web server",
				async () => (await import("@/features/settings/WebServerPage")).WebServerPage,
			),
			settingsChild(
				"updates",
				"Updates",
				async () => (await import("@/features/settings/UpdatesPage")).UpdatesPage,
			),
			settingsChild(
				"security",
				"Account security",
				async () => (await import("@/features/account/SecurityPage")).SecurityPage,
			),
		],
	},
];

const authLayout: RouteObject = {
	lazy: async () => ({ Component: (await import("@/features/auth/AuthLayout")).AuthLayout }),
	children: [
		{
			element: <RedirectIfAuthenticated />,
			children: [
				{
					path: "sign-in",
					lazy: async () => ({
						Component: (await import("@/features/auth/SignInRoute")).SignInRoute,
					}),
				},
			],
		},
		{
			path: "setup",
			lazy: async () => ({ Component: (await import("@/features/setup/SetupPage")).SetupPage }),
		},
		{
			path: "reset-password",
			lazy: async () => ({
				Component: (await import("@/features/auth/ResetPasswordPage")).ResetPasswordPage,
			}),
		},
		{
			path: "invite/:invitationId",
			lazy: async () => ({
				Component: (await import("@/features/org/AcceptInvitationPage")).AcceptInvitationPage,
			}),
		},
	],
};

const devRoutes: RouteObject[] = import.meta.env.DEV
	? [
			{
				path: "_design",
				lazy: async () => ({ Component: (await import("@/design/DesignPage")).DesignPage }),
			},
		]
	: [];

/** Templates, databases, backups and schedules: the data pages of the catalog, storage and automation sections. */
const dataRoutes: RouteObject[] = [
	{
		path: "templates",
		handle: { crumb: "Templates", section: "templates" } satisfies RouteHandle,
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/templates/TemplatesPage")).TemplatesPage,
				}),
			},
			{
				path: ":templateId",
				lazy: async () => ({
					Component: (await import("@/features/templates/TemplateDetailPage")).TemplateDetailPage,
				}),
			},
		],
	},
	{
		path: "databases",
		handle: { crumb: "Databases", section: "databases" } satisfies RouteHandle,
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/databases/DatabasesPage")).DatabasesPage,
				}),
			},
			{
				path: ":databaseId",
				lazy: async () => ({
					Component: (await import("@/features/databases/DatabaseDetailPage")).DatabaseDetailPage,
				}),
			},
		],
	},
	{
		path: "backups",
		handle: { crumb: "Backups", section: "backups" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/backups/BackupsPage")).BackupsPage,
		}),
	},
	{
		path: "schedules",
		handle: { crumb: "Schedules", section: "schedules" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/schedules/SchedulesPage")).SchedulesPage,
		}),
	},
];

/** Overview, deployments and servers: the runtime-facing pages. */
const runtimeRoutes: RouteObject[] = [
	{
		path: "overview",
		handle: { crumb: "Overview", section: "overview" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/dashboard/OverviewPage")).OverviewPage,
		}),
	},
	{
		path: "deployments",
		handle: { crumb: "Deployments", section: "deployments" } satisfies RouteHandle,
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/deployments/DeploymentsPage")).DeploymentsPage,
				}),
			},
			{
				path: ":deploymentId",
				lazy: async () => ({
					Component: (await import("@/features/deployments/DeploymentPage")).DeploymentPage,
				}),
			},
		],
	},
	{
		path: "nodes",
		handle: { crumb: "Servers and Clusters", section: "nodes" } satisfies RouteHandle,
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/nodes/NodesPage")).NodesPage,
				}),
			},
			{
				path: ":nodeId",
				lazy: async () => ({
					Component: (await import("@/features/nodes/NodePage")).NodePage,
				}),
			},
		],
	},
];

/** Monitoring, requests and the Docker page. */
const observeRoutes: RouteObject[] = [
	{
		path: "monitoring",
		handle: { crumb: "Monitoring", section: "monitoring" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/monitoring/MonitoringPage")).MonitoringPage,
		}),
	},
	{
		path: "uptime",
		handle: { crumb: "Uptime", section: "uptime" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/uptime/UptimePage")).UptimePage,
		}),
	},
	{
		path: "requests",
		handle: { crumb: "Requests", section: "requests" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/requests/RequestsPage")).RequestsPage,
		}),
	},
	{
		path: "logs",
		handle: { crumb: "Logs", section: "logs" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/logs/LogsPage")).LogsPage,
		}),
	},
	{
		path: "docker",
		handle: { crumb: "Docker", section: "docker" } satisfies RouteHandle,
		lazy: async () => ({
			Component: (await import("@/features/docker/DockerPage")).DockerPage,
		}),
	},
];

/** The Help section: landing, one section's guides, one guide. */
const helpRoutes: RouteObject[] = [
	{
		path: "help",
		handle: { crumb: "Help", section: "help" } satisfies RouteHandle,
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/help/HelpLandingPage")).HelpLandingPage,
				}),
			},
			{
				path: ":section",
				lazy: async () => ({
					Component: (await import("@/features/help/HelpSectionPage")).HelpSectionPage,
				}),
			},
			{
				path: ":section/:slug",
				lazy: async () => ({
					Component: (await import("@/features/help/GuidePage")).GuidePage,
				}),
			},
		],
	},
];

/** The guided create flow: the chooser, an app from Git or an image, a database, and the live progress page. */
const newRoutes: RouteObject[] = [
	{
		path: "new",
		handle: { crumb: "New" } satisfies RouteHandle,
		children: [
			{
				index: true,
				lazy: async () => ({
					Component: (await import("@/features/new/NewPage")).NewPage,
				}),
			},
			{
				path: "git",
				lazy: async () => ({
					Component: (await import("@/features/new/NewAppPage")).NewGitPage,
				}),
			},
			{
				path: "image",
				lazy: async () => ({
					Component: (await import("@/features/new/NewAppPage")).NewImagePage,
				}),
			},
			{
				path: "database",
				lazy: async () => ({
					Component: (await import("@/features/new/NewDatabasePage")).NewDatabasePage,
				}),
			},
			{
				path: "progress/:serviceId",
				lazy: async () => ({
					Component: (await import("@/features/new/DeployProgressPage")).DeployProgressPage,
				}),
			},
		],
	},
];

export const routes: RouteObject[] = [
	{
		element: <Root />,
		errorElement: <RouteErrorBoundary />,
		HydrateFallback: BootScreen,
		children: [
			authLayout,
			{
				path: "status/:slug",
				lazy: async () => ({
					Component: (await import("@/features/uptime/PublicStatusPage")).PublicStatusPage,
				}),
			},
			...devRoutes,
			{
				element: <RequireAuth />,
				children: [
					{
						lazy: async () => ({ Component: (await import("./shell/AppShell")).AppShell }),
						children: [
							{ index: true, element: <Navigate to="/overview" replace /> },
							...runtimeRoutes,
							...observeRoutes,
							...helpRoutes,
							...projectRoutes,
							...newRoutes,
							...dataRoutes,
							...adminRoutes,
						],
					},
				],
			},
			{ path: "*", element: <NotFoundState /> },
		],
	},
];

export const router = createBrowserRouter(routes);
