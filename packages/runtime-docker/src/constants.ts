/**
 * Pinned by tag and by multi-arch index digest so a moved tag cannot change what runs on a node.
 * Bump both together after checking the upstream release notes.
 */
export const TRAEFIK_IMAGE =
	"traefik:v3.7.19@sha256:aa942a00bce033c909bf1f7e861d93761be4b31a035f10d2410d33e38a8f41cf";
/** Small utility image for health probes and one-shot volume setup. Has wget and nc, runs without a shell. */
export const HELPER_IMAGE =
	"busybox:1.37.0@sha256:a7dbc319b1438115a207e11930dc4bb3e643dcb3ec0bdd694bb36cd8fad289ec";

export const EDGE_ACME_VOLUME = "wcws-edge-acme";
/** Named volume that holds delivered certificates and keys. Only the proxy user can read it. */
export const EDGE_CERTS_VOLUME = "wcws-edge-certs";
/** Where the proxy sees `EDGE_CERTS_VOLUME` (read-only). */
export const EDGE_CERTS_MOUNT = "/etc/traefik/certs";
export const EDGE_RESOLVER = "letsencrypt";
/**
 * External edge mode (single-server installs): the proxy is a container the control plane's compose project runs, not one
 * this runtime creates. Its entrypoints listen on these ports inside the container (deploy/docker-compose.single-server.yml
 * publishes them), and the route files the runtime writes carry this name prefix so they can share a directory with the
 * control plane's own route file without ever touching it.
 */
export const EXTERNAL_EDGE_HTTP_PORT = 8080;
export const EXTERNAL_EDGE_HTTPS_PORT = 8443;
export const EXTERNAL_ROUTE_PREFIX = "wcws-app-";
/** Unprivileged `nonroot` uid/gid used by the proxy. */
export const EDGE_UID = 65532;
export const EDGE_GID = 65532;
export const EDGE_USER = `${EDGE_UID}:${EDGE_GID}`;
export const HELPER_USER = "65534:65534";

export const DOCKER_LABELS = {
	component: "wcws.io/component",
	configHash: "wcws.io/config-hash",
	desiredReplicas: "wcws.io/desired-replicas",
	routing: "wcws.io/routing",
	acme: "wcws.io/acme",
	/** Comma separated provider kinds the proxy has a DNS-01 resolver for. Empty when none. */
	dnsResolvers: "wcws.io/dns-resolvers",
	httpsPort: "wcws.io/https-port",
	/** Name of the certificate resolver the proxy was started with, when it is not the default `letsencrypt`. */
	resolver: "wcws.io/resolver",
	/** Index of the config mount a content-addressed config volume belongs to. */
	configMount: "wcws.io/config-mount",
	/** Autoscaling data the node needs to scale a workload without its desired spec: health check and sleep settings. */
	scaling: "wcws.io/scaling",
	/** Id and phase of the database import job a container belongs to; cancelling finds the container by the id. */
	jobId: "wcws.io/job-id",
	jobPhase: "wcws.io/job-phase",
} as const;

export const COMPONENTS = {
	edgeProxy: "edge-proxy",
	job: "job",
	workload: "workload",
	/** Volume a restore is staged in before it replaces the real one. */
	restoreScratch: "restore-scratch",
	/** Volume that holds what a database import job wrote (its safety backup). Kept after the job so the file can be fetched. */
	importVolume: "import-volume",
} as const;

export const LOG_MAX_SIZE = "10m";
export const LOG_MAX_FILES = "3";
export const WORKLOAD_PIDS_LIMIT = 512;
export const STOP_TIMEOUT_SEC = 10;
export const MIB = 1024 * 1024;
/** Pool used when Docker's own default address pools are exhausted. */
export const DEFAULT_FALLBACK_SUBNET_POOL = "10.201.0.0/16";
export const DEFAULT_DRAIN_MS = 3000;
/** Without a spec health check, a replica counts as healthy after running this long without restarting. */
export const DEFAULT_STABLE_MS = 5000;

/** Where the proxy sees the access log directory (read-write); the host side is `<dataDir>/edge-access`. */
export const EDGE_ACCESS_LOG_MOUNT = "/var/log/traefik";
export const EDGE_ACCESS_LOG_FILE = "access.log";
/** The agent rotates the file at this size and keeps one previous file, so the log never exceeds twice this. */
export const ACCESS_LOG_MAX_BYTES = 16 * MIB;
