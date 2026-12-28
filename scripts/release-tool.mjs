#!/usr/bin/env node
// Release publishing helper used by scripts/release-keygen.sh, scripts/package.sh and scripts/package-agent.sh.
// Plain Node (no dependencies) so it runs on a workstation without installing the repository.
//
//   node scripts/release-tool.mjs keygen <private-key-path>
//   node scripts/release-tool.mjs manifest --dir <dist-release> --version V --kind control|agent --file <artifact>
//        [--channel stable|beta] [--min-from V] [--critical true|false] [--expires-days N]
//        [--notes-file F | --changelog CHANGELOG.md] [--migration-notes-file F] [--name release.json]
//   node scripts/release-tool.mjs sign --key <private-key> --pin <deploy/release-public-key.pem> --file <release.json>
//
// The manifest format is documented in docs/RELEASING.md and enforced by packages/shared/src/release.ts.
import {
	createHash,
	createPrivateKey,
	createPublicKey,
	generateKeyPairSync,
	sign,
	verify,
} from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER =
	/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?$/;
const ARTIFACT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PEM_BLOCK = /-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----/g;
const KINDS = ["control", "agent"];
const CHANNELS = ["stable", "beta"];
const NOTES_MAX = 20_000;
const MIGRATION_NOTES_MAX = 10_000;

function fail(message) {
	process.stderr.write(`release-tool: ${message}\n`);
	process.exit(1);
}

function options(argv) {
	const out = {};
	for (let i = 0; i < argv.length; i += 2) {
		const flag = argv[i];
		const value = argv[i + 1];
		if (!flag?.startsWith("--") || value === undefined) fail(`bad arguments near '${flag ?? ""}'`);
		out[flag.slice(2)] = value;
	}
	return out;
}

const need = (opts, name) => opts[name] ?? fail(`--${name} is required`);

function fingerprint(publicKey) {
	const der = publicKey.export({ type: "spki", format: "der" });
	return createHash("sha256").update(der).digest("hex");
}

function keygen(path) {
	const target = resolve(path);
	if (existsSync(target) || existsSync(`${target}.pub`)) {
		fail(`${target} (or ${target}.pub) already exists; refusing to overwrite a release key`);
	}
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	writeFileSync(target, privateKey.export({ type: "pkcs8", format: "pem" }), {
		mode: 0o600,
		flag: "wx",
	});
	const pub = publicKey.export({ type: "spki", format: "pem" });
	writeFileSync(`${target}.pub`, pub, { mode: 0o644, flag: "wx" });
	process.stdout.write(`${pub}`);
	process.stderr.write(`fingerprint (sha256 of the public key): ${fingerprint(publicKey)}\n`);
}

function readPrivateKey(path) {
	const mode = statSync(path).mode & 0o777;
	if ((mode & 0o077) !== 0) {
		fail(`${path} is accessible to other users (mode ${mode.toString(8)}); run: chmod 600 ${path}`);
	}
	const key = createPrivateKey(readFileSync(path));
	if (key.asymmetricKeyType !== "ed25519") fail(`${path} is not an Ed25519 private key`);
	return key;
}

function pinnedKeys(path) {
	const text = readFileSync(path, "utf8");
	return (text.match(PEM_BLOCK) ?? []).map((block) => createPublicKey(block));
}

/** Sign `data` with the private key and prove the signature verifies against a key pinned in `pin`. */
function signChecked({ key, pin, data }) {
	const privateKey = readPrivateKey(key);
	const pinned = pinnedKeys(pin);
	if (pinned.length === 0) {
		fail(
			`${pin} holds no public key. Paste the output of scripts/release-keygen.sh there, rebuild the image and package, then sign.`,
		);
	}
	const signature = sign(null, data, privateKey);
	const mine = fingerprint(createPublicKey(privateKey));
	if (!pinned.some((p) => fingerprint(p) === mine && verify(null, data, p, signature))) {
		fail(
			`the signing key is not pinned in ${pin}; installations built from this repository would refuse the release`,
		);
	}
	return { signature, mine };
}

function signFile({ key, pin, file }) {
	const { signature, mine } = signChecked({ key, pin, data: readFileSync(file) });
	writeFileSync(`${file}.sig`, `${signature.toString("base64")}\n`, { mode: 0o644 });
	process.stdout.write(
		`signed ${basename(file)} -> ${basename(file)}.sig (key ${mine.slice(0, 16)})\n`,
	);
}

function sha256File(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function changelogSection(path, version) {
	const lines = readFileSync(path, "utf8").split("\n");
	for (const heading of [version, "Unreleased"]) {
		const start = lines.findIndex((l) => l.startsWith(`## [${heading}]`));
		if (start < 0) continue;
		let end = lines.findIndex((l, i) => i > start && l.startsWith("## "));
		if (end < 0) end = lines.length;
		return lines
			.slice(start + 1, end)
			.join("\n")
			.trim();
	}
	return "";
}

function readText(path, max, what) {
	const text = readFileSync(path, "utf8").trim();
	if (text.length > max) fail(`${what} is longer than ${max} characters`);
	return text;
}

function manifest(opts) {
	const dir = resolve(need(opts, "dir"));
	const version = need(opts, "version");
	const kind = need(opts, "kind");
	const file = resolve(need(opts, "file"));
	if (!SEMVER.test(version)) {
		fail(
			`'${version}' is not a semantic version (1.4.0 or 1.5.0-beta.2); signed releases need one`,
		);
	}
	if (!KINDS.includes(kind)) fail(`--kind must be one of ${KINDS.join(", ")}`);
	const channel = opts.channel ?? "stable";
	if (!CHANNELS.includes(channel)) fail(`--channel must be one of ${CHANNELS.join(", ")}`);
	const minFrom = opts["min-from"] ?? "0.0.0";
	if (!SEMVER.test(minFrom)) fail(`--min-from '${minFrom}' is not a semantic version`);
	const name = basename(file);
	if (!ARTIFACT_NAME.test(name)) fail(`artifact name '${name}' is not publishable`);
	const out = `${dir}/${opts.name ?? "release.json"}`;

	let previous = null;
	if (existsSync(out)) {
		try {
			previous = JSON.parse(readFileSync(out, "utf8"));
		} catch {
			previous = null;
		}
	}
	// Both package scripts add to one manifest for the same version and channel; anything else starts afresh.
	const merge = previous?.version === version && previous?.channel === channel;
	const kept = merge ? previous.artifacts.filter((a) => a.kind !== kind) : [];
	const artifacts = [...kept, { kind, name, size: statSync(file).size, sha256: sha256File(file) }];
	artifacts.sort((a, b) => a.kind.localeCompare(b.kind));

	let notes = "";
	if (opts["notes-file"]) notes = readText(opts["notes-file"], NOTES_MAX, "the release notes");
	else if (opts.changelog && existsSync(opts.changelog))
		notes = changelogSection(opts.changelog, version);
	if (notes === "") notes = merge ? previous.notes : `Release ${version}.`;
	if (notes.length > NOTES_MAX) notes = `${notes.slice(0, NOTES_MAX - 1)}…`;
	const migrationNotes = opts["migration-notes-file"]
		? readText(opts["migration-notes-file"], MIGRATION_NOTES_MAX, "the migration notes")
		: merge
			? previous.migrationNotes
			: "No manual steps. Database migrations run automatically and only add to the schema.";

	const now = new Date();
	const days = Number(opts["expires-days"] ?? "0");
	if (!Number.isInteger(days) || days < 0)
		fail("--expires-days must be a whole number (0 = never)");
	const publishedAt = merge ? previous.publishedAt : now.toISOString();
	const body = {
		schema: 1,
		product: "wcws-control",
		version,
		channel,
		publishedAt,
		...(days > 0
			? { expiresAt: new Date(Date.parse(publishedAt) + days * 86_400_000).toISOString() }
			: merge && previous.expiresAt
				? { expiresAt: previous.expiresAt }
				: {}),
		minimumFromVersion: minFrom,
		critical:
			opts.critical === "true" ||
			(merge && previous.critical === true && opts.critical === undefined),
		notes,
		migrationNotes,
		artifacts,
	};
	writeFileSync(out, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o644 });
	process.stdout.write(`${out}: ${artifacts.map((a) => `${a.kind}=${a.name}`).join(", ")}\n`);
}

const [command, ...rest] = process.argv.slice(2);
// Node resolves symlinks in the module URL, but argv can still name /tmp or a linked checkout.
if (
	process.argv[1] &&
	existsSync(process.argv[1]) &&
	fileURLToPath(import.meta.url) === realpathSync(process.argv[1])
) {
	if (command === "keygen") keygen(rest[0] ?? fail("keygen needs a private key path"));
	else if (command === "manifest") manifest(options(rest));
	else if (command === "sign") {
		const opts = options(rest);
		signFile({ key: need(opts, "key"), pin: need(opts, "pin"), file: need(opts, "file") });
	} else if (command === "preflight") {
		// Run before the long build: fail now when the key is unusable or not the one the build will pin.
		const opts = options(rest);
		signChecked({ key: need(opts, "key"), pin: need(opts, "pin"), data: Buffer.from("preflight") });
	} else fail("usage: release-tool.mjs keygen|manifest|sign|preflight ...");
}
