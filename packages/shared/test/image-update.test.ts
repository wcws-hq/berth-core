import { describe, expect, it } from "vitest";
import {
	compareImageDigests,
	releaseNotesUrl,
	splitImageReference,
	tagKind,
} from "../src/image-update";

const A = `sha256:${"a".repeat(64)}`;
const B = `sha256:${"b".repeat(64)}`;

describe("splitImageReference", () => {
	it("puts a bare Docker Hub name under library and keeps the tag", () => {
		expect(splitImageReference("postgres:17.12")).toEqual({
			registry: "docker.io",
			repository: "library/postgres",
			tag: "17.12",
			digest: null,
		});
	});

	it("reads an owner on Docker Hub, a registry host with a port and a digest", () => {
		expect(splitImageReference("grafana/grafana:11.2.0")).toMatchObject({
			registry: "docker.io",
			repository: "grafana/grafana",
		});
		expect(splitImageReference("registry.example.com:5000/team/app:2")).toMatchObject({
			registry: "registry.example.com:5000",
			repository: "team/app",
			tag: "2",
		});
		expect(splitImageReference(`ghcr.io/acme/web@${A}`)).toMatchObject({
			registry: "ghcr.io",
			repository: "acme/web",
			tag: null,
			digest: A,
		});
	});

	it("does not take a tag's colon for a registry port", () => {
		expect(splitImageReference("acme/web:1.0")).toMatchObject({
			registry: "docker.io",
			tag: "1.0",
		});
	});

	it("refuses what could not be put into a registry URL", () => {
		for (const bad of [
			"registry.example.com/../etc:1",
			"registry.example.com/Acme/App:1",
			"registry.example.com/acme/web:bad tag",
			"registry.example.com/acme/web@sha256:short",
			"registry.example.com//web:1",
			"",
		]) {
			expect(splitImageReference(bad), bad).toBeNull();
		}
	});
});

describe("tagKind", () => {
	it.each([
		["nginx:latest", "moving"],
		["nginx", "moving"],
		["postgres:17", "moving"],
		["mysql:8.4", "moving"],
		["redis:7.4-alpine", "moving"],
		["nginx:stable", "moving"],
		["nginx:1.27.3", "pinned"],
		["nginx:v1.27.3-alpine", "pinned"],
		["ghcr.io/acme/web:2.1.0", "pinned"],
		[`ghcr.io/acme/web@${A}`, "pinned"],
	])("%s is %s", (image, kind) => {
		expect(tagKind(image)).toBe(kind);
	});

	it("treats major.minor as one exact release only for Postgres", () => {
		expect(tagKind("postgres:17.12")).toBe("pinned");
		expect(tagKind("postgres:17.12-alpine")).toBe("pinned");
		expect(tagKind("mariadb:11.8")).toBe("moving");
		expect(tagKind("someone/postgres-tools:17.12")).toBe("moving");
	});

	it("falls back to moving for a reference it cannot read", () => {
		expect(tagKind("not a reference")).toBe("moving");
	});
});

describe("compareImageDigests", () => {
	it("is current when the node holds the digest the registry serves, among several", () => {
		expect(compareImageDigests([B, A], A)).toBe("current");
	});

	it("is available when the registry serves a digest the node does not hold", () => {
		expect(compareImageDigests([A], B)).toBe("available");
	});

	it("cannot tell when the node has no registry digest for the image", () => {
		expect(compareImageDigests([], A)).toBe("unknown");
	});
});

describe("releaseNotesUrl", () => {
	const label = "https://github.com/acme/web";

	it("links the releases page of a GitHub source for ghcr.io and Docker Hub images", () => {
		expect(releaseNotesUrl("ghcr.io/acme/web:1", label)).toBe(
			"https://github.com/acme/web/releases",
		);
		expect(releaseNotesUrl("acme/web:1", label)).toBe("https://github.com/acme/web/releases");
	});

	it("reduces a .git suffix and a tree path to the repository", () => {
		expect(releaseNotesUrl("ghcr.io/acme/web:1", "https://github.com/acme/web.git")).toBe(
			"https://github.com/acme/web/releases",
		);
		expect(releaseNotesUrl("ghcr.io/acme/web:1", "https://github.com/acme/web/tree/main/app")).toBe(
			"https://github.com/acme/web/releases",
		);
		expect(releaseNotesUrl("ghcr.io/acme/foo.js:1", "https://github.com/acme/foo.js.git")).toBe(
			"https://github.com/acme/foo.js/releases",
		);
	});

	it("gives nothing for other registries, other hosts, lookalikes, plain http and missing labels", () => {
		expect(releaseNotesUrl("quay.io/acme/web:1", label)).toBeNull();
		expect(releaseNotesUrl("ghcr.io/acme/web:1", "https://gitlab.com/acme/web")).toBeNull();
		expect(
			releaseNotesUrl("ghcr.io/acme/web:1", "https://github.com.evil.test/acme/web"),
		).toBeNull();
		expect(releaseNotesUrl("ghcr.io/acme/web:1", "https://user@github.com/acme/web")).toBeNull();
		expect(releaseNotesUrl("ghcr.io/acme/web:1", "http://github.com/acme/web")).toBeNull();
		expect(releaseNotesUrl("ghcr.io/acme/web:1", "https://github.com/acme")).toBeNull();
		expect(releaseNotesUrl("ghcr.io/acme/web:1", "git@github.com:acme/web.git")).toBeNull();
		expect(releaseNotesUrl("ghcr.io/acme/web:1", null)).toBeNull();
	});
});
