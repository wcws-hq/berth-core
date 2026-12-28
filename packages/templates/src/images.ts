type RunAs = { uid: number; gid: number };
export type ImageProfile = {
	runAs?: RunAs;
	cpuMillis?: number;
	memoryMiB?: number;
};

/** Repository part of an image reference: no registry host, tag or digest, `library/` dropped. */
function imageRepository(image: string): string {
	const noDigest = image.split("@")[0] ?? image;
	const parts = noDigest.split("/");
	const first = parts[0] ?? "";
	const hasRegistry =
		parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
	const path = (hasRegistry ? parts.slice(1) : parts).join("/");
	const lastColon = path.lastIndexOf(":");
	const repo = lastColon > path.lastIndexOf("/") ? path.slice(0, lastColon) : path;
	return repo.replace(/^library\//, "");
}

function imageTag(image: string): string {
	const noDigest = image.split("@")[0] ?? image;
	const last = noDigest.split("/").pop() ?? "";
	return last.includes(":") ? (last.split(":")[1] ?? "") : "";
}

/**
 * Images whose data directories are owned by a fixed uid in the image. Docker copies that ownership
 * into a fresh named volume, so the container must run as the same uid to be able to write to it.
 * Anything not listed runs as the platform default uid.
 */
const PROFILES: Record<string, ImageProfile> = {
	postgres: { runAs: { uid: 999, gid: 999 } },
	"postgis/postgis": { runAs: { uid: 999, gid: 999 } },
	"pgvector/pgvector": { runAs: { uid: 999, gid: 999 } },
	mysql: { runAs: { uid: 999, gid: 999 }, memoryMiB: 1024 },
	mariadb: { runAs: { uid: 999, gid: 999 } },
	mongo: { runAs: { uid: 999, gid: 999 } },
	redis: { runAs: { uid: 999, gid: 999 } },
	"valkey/valkey": { runAs: { uid: 999, gid: 999 } },
	memcached: { runAs: { uid: 11211, gid: 11211 } },
	rabbitmq: { runAs: { uid: 999, gid: 999 } },
	"clickhouse/clickhouse-server": { runAs: { uid: 101, gid: 101 }, memoryMiB: 1024 },
	"grafana/grafana": { runAs: { uid: 472, gid: 472 } },
	"grafana/grafana-oss": { runAs: { uid: 472, gid: 472 } },
	"grafana/grafana-enterprise": { runAs: { uid: 472, gid: 472 } },
	"n8nio/n8n": { runAs: { uid: 1000, gid: 1000 }, memoryMiB: 1024 },
	ghost: { runAs: { uid: 1000, gid: 1000 }, memoryMiB: 1024 },
	"dpage/pgadmin4": { runAs: { uid: 5050, gid: 5050 } },
	"metabase/metabase": { runAs: { uid: 2000, gid: 2000 }, memoryMiB: 1024 },
	"keycloak/keycloak": { runAs: { uid: 1000, gid: 1000 }, memoryMiB: 1024 },
};

const alpineOverrides: Record<string, RunAs> = {
	// Alpine builds of these images use different ids than the Debian builds.
	postgres: { uid: 70, gid: 70 },
	redis: { uid: 999, gid: 1000 },
	"valkey/valkey": { uid: 999, gid: 1000 },
	memcached: { uid: 11211, gid: 11211 },
};

export function imageProfile(image: string): ImageProfile {
	const repo = imageRepository(image);
	// Bitnami images all run as uid 1001 with group-writable data directories.
	if (repo.startsWith("bitnami/")) return { runAs: { uid: 1001, gid: 1001 } };
	const base = PROFILES[repo] ?? {};
	const alpine = imageTag(image).includes("alpine") ? alpineOverrides[repo] : undefined;
	return alpine ? { ...base, runAs: alpine } : base;
}

/** Images that cannot start unless they begin as root (privilege dropping done by an init system). */
export function requiresRoot(image: string): string | null {
	const repo = imageRepository(image);
	if (repo.startsWith("linuxserver/")) {
		return "LinuxServer.io images use s6-overlay and must start as root";
	}
	return null;
}
