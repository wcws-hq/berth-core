import type { TarFile } from "./context";

/** Tag, not digest: rebuilding picks up nginx security fixes, and the Trivy gate scans the result. */
export const STATIC_BASE_IMAGE = "nginxinc/nginx-unprivileged:1.27-alpine";
export const STATIC_PORT = 8080;
/** Directory inside the generated context that holds the published files. */
export const STATIC_SITE_DIR = "site";

export function staticDockerfile(): string {
	return [
		`FROM ${STATIC_BASE_IMAGE}`,
		"COPY nginx.conf /etc/nginx/conf.d/default.conf",
		`COPY ${STATIC_SITE_DIR}/ /usr/share/nginx/html/`,
		`EXPOSE ${STATIC_PORT}`,
		"",
	].join("\n");
}

/**
 * Server block for nginx-unprivileged (runs as uid 101, pid file under /tmp).
 * Dotfiles other than .well-known are never served, directory listings are off.
 */
export function staticNginxConf(): string {
	return [
		"server {",
		`\tlisten ${STATIC_PORT};`,
		`\tlisten [::]:${STATIC_PORT};`,
		"\tserver_name _;",
		"\tserver_tokens off;",
		"\troot /usr/share/nginx/html;",
		"\tindex index.html;",
		"\tautoindex off;",
		"\tadd_header X-Content-Type-Options nosniff always;",
		"\tadd_header Referrer-Policy strict-origin-when-cross-origin always;",
		"\tadd_header X-Frame-Options SAMEORIGIN always;",
		"\tlocation ~ /\\.(?!well-known) {",
		"\t\tdeny all;",
		"\t}",
		"\tlocation / {",
		"\t\ttry_files $uri $uri/ =404;",
		"\t}",
		"}",
		"",
	].join("\n");
}

export function staticContextFiles(): TarFile[] {
	return [
		{ name: "Dockerfile", content: staticDockerfile() },
		{ name: "nginx.conf", content: staticNginxConf() },
	];
}
