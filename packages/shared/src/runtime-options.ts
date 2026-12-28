import { z } from "zod";

/**
 * Every Docker network and Kubernetes namespace Berth creates (environment scopes, the edge network) starts with this.
 * A service can never name such a network as an extra network, so it cannot join another environment's scope.
 */
export const PLATFORM_NAME_PREFIX = "wcws-";

/** Networks that exist on every Docker host and are shared by unrelated containers or the host itself. */
export const RESERVED_NETWORK_NAMES: readonly string[] = ["bridge", "host", "none"];

export const ULIMIT_NAMES = [
	"nofile",
	"nproc",
	"core",
	"memlock",
	"stack",
	"as",
	"cpu",
	"fsize",
	"locks",
	"sigpending",
	"msgqueue",
	"nice",
	"rtprio",
] as const;
export type UlimitName = (typeof ULIMIT_NAMES)[number];

export const MAX_ULIMITS = 16;
export const MAX_EXTRA_NETWORKS = 8;

const limitValue = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const UlimitSchema = z
	.object({ name: z.enum(ULIMIT_NAMES), soft: limitValue, hard: limitValue })
	.refine((u) => u.soft <= u.hard, {
		message: "The soft limit cannot be above the hard limit.",
		path: ["soft"],
	});
export type Ulimit = z.infer<typeof UlimitSchema>;

export const RESTART_POLICIES = ["no", "on-failure", "always", "unless-stopped"] as const;
export const RestartPolicySchema = z.enum(RESTART_POLICIES);
export type RestartPolicy = z.infer<typeof RestartPolicySchema>;
/** What a container did before the field existed, and what a spec without it still gets. */
export const DEFAULT_RESTART_POLICY: RestartPolicy = "unless-stopped";

/** `uid` or `uid:gid`, digits only: a name could not be checked for root before the container starts. */
export const USER_RE = /^\d{1,10}(:\d{1,10})?$/;
export const UserSchema = z
	.string()
	.regex(USER_RE, "must be a numeric user id, or user id and group id as uid:gid");

/** One DNS label: the hostname the container sees for itself. */
export const CONTAINER_HOSTNAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const ContainerHostnameSchema = z
	.string()
	.regex(CONTAINER_HOSTNAME_RE, "must be a single DNS label: lowercase letters, digits and dashes");

/** Docker network name charset, restricted so a name can never act as a flag, a path or a `container:` reference. */
export const NETWORK_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;
export const NetworkNameSchema = z
	.string()
	.regex(
		NETWORK_NAME_RE,
		"letters, digits, dot, dash and underscore, starting with a letter or digit",
	);

/** Whether a network name belongs to the platform or is a shared engine network, so it is never attachable. */
export function isReservedNetworkName(name: string): boolean {
	const lower = name.toLowerCase();
	return lower.startsWith(PLATFORM_NAME_PREFIX) || RESERVED_NETWORK_NAMES.includes(lower);
}

/** The numeric user and group of a workload. A `user` without a group takes the group of `security.runAsGroup`. */
export function effectiveRunAs(spec: {
	user?: string | undefined;
	security: { runAsUser: number; runAsGroup: number };
}): { uid: number; gid: number } {
	if (spec.user === undefined) {
		return { uid: spec.security.runAsUser, gid: spec.security.runAsGroup };
	}
	const [uid = "", gid] = spec.user.split(":");
	return { uid: Number(uid), gid: gid === undefined ? spec.security.runAsGroup : Number(gid) };
}

/** Most arguments of a release command and the longest one. */
export const MAX_RELEASE_ARGS = 64;
export const MAX_RELEASE_ARG_LENGTH = 1024;
/** How long a release command may run when the spec does not say, and the most it may be given. */
export const DEFAULT_RELEASE_TIMEOUT_SEC = 300;
export const MAX_RELEASE_TIMEOUT_SEC = 1800;

/**
 * The program and arguments of a command that runs once in a short-lived container before a new revision gets
 * traffic. The first element names the program and cannot be empty; no shell is involved.
 */
export const ReleaseCommandSchema = z
	.array(z.string().max(MAX_RELEASE_ARG_LENGTH))
	.min(1)
	.max(MAX_RELEASE_ARGS)
	.refine((argv) => (argv[0] ?? "").length > 0, {
		message: "The first element is the program to run and cannot be empty.",
	});
export const ReleaseTimeoutSchema = z.number().int().min(1).max(MAX_RELEASE_TIMEOUT_SEC);
