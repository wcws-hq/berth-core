import type { ImageUpdateView } from "@wcws/shared";
import { describe, expect, it } from "vitest";
import {
	canUpdateNow,
	hasImageUpdate,
	imageUpdateHeadline,
	imageUpdateText,
	updateConfirmCopy,
} from "./image-update-model";

const view = (over: Partial<ImageUpdateView> = {}): ImageUpdateView => ({
	state: "available",
	image: "postgres:17.12",
	tag: "pinned",
	checkedAt: "2026-11-16T10:00:00.000Z",
	message: null,
	releaseNotesUrl: null,
	...over,
});

describe("image update model", () => {
	it("flags only an available update", () => {
		expect(hasImageUpdate(view())).toBe(true);
		for (const state of [
			"unchecked",
			"current",
			"unknown",
			"failed",
			"too_old",
			"unsupported",
		] as const) {
			expect(hasImageUpdate(view({ state }))).toBe(false);
		}
		expect(hasImageUpdate(null)).toBe(false);
		expect(hasImageUpdate(undefined)).toBe(false);
	});

	it("offers Update now only for an available update to someone who may deploy", () => {
		expect(canUpdateNow(view(), true)).toBe(true);
		expect(canUpdateNow(view(), false)).toBe(false);
		expect(canUpdateNow(view({ state: "current" }), true)).toBe(false);
		expect(canUpdateNow(view({ state: "too_old" }), true)).toBe(false);
	});

	it("tells a moving tag from a pinned one when an update is available", () => {
		expect(imageUpdateText(view({ tag: "moving" }))).toMatch(/follows new releases/);
		expect(imageUpdateText(view({ tag: "pinned" }))).toMatch(/exact version/);
		expect(imageUpdateText(view({ tag: "pinned" }))).toMatch(/rebuilt/);
	});

	it("says plainly that an old agent cannot check, without an error", () => {
		expect(imageUpdateText(view({ state: "too_old", message: "ignored" }))).toBe(
			"This server's agent is too old to check for image updates. Update the agent first.",
		);
	});

	it("shows the server's message for unknown, failed and unsupported, with a fallback", () => {
		for (const state of ["unknown", "failed", "unsupported"] as const) {
			expect(imageUpdateText(view({ state, message: "pinned to a digest" }))).toBe(
				"pinned to a digest",
			);
			expect(imageUpdateText(view({ state, message: null })).length).toBeGreaterThan(0);
		}
	});

	it("headlines an update and keeps the quiet title otherwise", () => {
		expect(imageUpdateHeadline(view())).toBe("Update available");
		expect(imageUpdateHeadline(view({ state: "current" }))).toBe("Image updates");
	});

	it("warns a database about the restart, the same-tag limit and the backup", () => {
		const db = updateConfirmCopy("database", "main-db", "postgres:17.12");
		expect(db.description).toMatch(/restarts/);
		expect(db.description).toMatch(/briefly unavailable/);
		expect(db.description).toMatch(/same tag \(postgres:17\.12\)/);
		expect(db.description).toMatch(/not move to a new major version/);
		expect(db.description).toMatch(/recent backup/);
	});

	it("asks a service to redeploy with the image the registry serves now", () => {
		const svc = updateConfirmCopy("service", "web", "ghcr.io/acme/web:latest");
		expect(svc.description).toBe(
			"Redeploy web with the newest image? The service is redeployed with the image the registry serves now for ghcr.io/acme/web:latest.",
		);
	});
});
