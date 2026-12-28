import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { writeUpdateRequest } from "../src/modules/updates/files";

const REPO = resolve(__dirname, "../../..");
const RELEASE_SRC = join(REPO, "deploy/release");
const root = mkdtempSync(join(tmpdir(), "wcws-updater-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const sh = (cmd: string, env: Record<string, string> = {}) =>
	spawnSync("bash", ["-c", cmd], { env: { ...process.env, ...env }, encoding: "utf8" });
// The updater needs OpenSSL 3 (Ed25519 verify) and jq; where they are missing the proof cannot run.
const capable = sh(`. ${RELEASE_SRC}/verify.sh; verify_requirements`).status === 0;
const d = capable ? describe : describe.skip;

type Pair = { priv: KeyObject; pem: string };
const keypair = (): Pair => {
	const { publicKey, privateKey } = generateKeyPairSync("ed25519");
	return { priv: privateKey, pem: publicKey.export({ type: "spki", format: "pem" }).toString() };
};
const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

function write(path: string, text: string | Buffer, mode = 0o644) {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, text);
	chmodSync(path, mode);
}

type Fixture = { site: string; installDir: string; bin: string; env: Record<string, string> };

/** An install at 1.0.0, a release site (what curl serves) and stubbed docker/curl/id/chown on PATH. */
function fixture(opts: {
	pinned: Pair;
	signer: Pair;
	version?: string;
	installed?: string;
	tamper?: boolean;
	badArtifact?: boolean;
	noSig?: boolean;
	badHealthFor?: string;
	/** Licence version recorded at install time (default "2.0", the version of LICENSE); null = no record. */
	licenseAccepted?: string | null;
	/** Also publish an agent package in the signed manifest; "bad-hash" lists a wrong SHA-256 for it. */
	agent?: "good" | "bad-hash";
}): Fixture {
	const dir = mkdtempSync(join(root, "f-"));
	const site = join(dir, "site");
	const installDir = join(dir, "install");
	const bin = join(dir, "bin");
	const version = opts.version ?? "1.1.0";
	// the release package
	const top = `berth-control-${version}`;
	const pkg = join(dir, "pkg", top);
	for (const f of [
		"upgrade.sh",
		"lib.sh",
		"verify.sh",
		"backup-db.sh",
		"wcws-updater.sh",
		"install.sh",
		"berth.sh",
		"uninstall.sh",
	]) {
		write(
			join(pkg, f),
			readFileSync(join(RELEASE_SRC, f)),
			f.endsWith(".sh") && f !== "lib.sh" && f !== "verify.sh" ? 0o755 : 0o644,
		);
	}
	// The licence texts and shared UI helpers every release ships (the installer and upgrade.sh need them).
	write(join(pkg, "ui.sh"), readFileSync(join(REPO, "scripts/installer/ui.sh")));
	for (const f of ["LICENSE", "NOTICE", "THIRD_PARTY_NOTICES.md"])
		write(join(pkg, f), readFileSync(join(REPO, f)));
	write(join(pkg, "ARCH"), "amd64\n");
	write(join(pkg, "images.tar"), "images");
	write(join(pkg, "docker-compose.prod.yml"), "name: x\n");
	write(join(pkg, "traefik/dynamic.yml"), "x: 1\n");
	write(join(pkg, "docker-compose.single-server.yml"), "name: x\n");
	write(join(pkg, "traefik/dynamic.single-server.yml"), "x: 2\n");
	write(join(pkg, ".env.example"), "WCWS_VERSION=0\n");
	write(join(pkg, "README.md"), "readme\n");
	write(join(pkg, "release-public-key.pem"), opts.pinned.pem);
	write(join(pkg, "systemd/wcws-updater.path"), "[Path]\n");
	write(join(pkg, "VERSION"), `${version}\n`);
	const files = [
		"upgrade.sh",
		"lib.sh",
		"verify.sh",
		"backup-db.sh",
		"wcws-updater.sh",
		"install.sh",
		"berth.sh",
		"uninstall.sh",
		"ui.sh",
		"LICENSE",
		"NOTICE",
		"THIRD_PARTY_NOTICES.md",
		"ARCH",
		"images.tar",
		"docker-compose.prod.yml",
		"traefik/dynamic.yml",
		"docker-compose.single-server.yml",
		"traefik/dynamic.single-server.yml",
		".env.example",
		"README.md",
		"release-public-key.pem",
		"systemd/wcws-updater.path",
		"VERSION",
	].sort();
	write(
		join(pkg, "SHA256SUMS"),
		files.map((f) => `${sha(readFileSync(join(pkg, f)))}  ${f}\n`).join(""),
	);
	mkdirSync(site, { recursive: true });
	const tarball = join(site, `${top}.tar.gz`);
	expect(spawnSync("tar", ["-czf", tarball, "-C", join(dir, "pkg"), top]).status).toBe(0);
	const tarBytes = readFileSync(tarball);
	const agentTop = `berth-agent-${version}-linux-amd64`;
	let agentArtifact: { kind: string; name: string; size: number; sha256: string }[] = [];
	if (opts.agent) {
		write(join(dir, "agentpkg", agentTop, "install-agent.sh"), "#!/bin/sh\nexit 0\n", 0o755);
		write(join(dir, "agentpkg", agentTop, "VERSION"), `${version}\n`);
		const agentTar = join(site, `${agentTop}.tar.gz`);
		expect(spawnSync("tar", ["-czf", agentTar, "-C", join(dir, "agentpkg"), agentTop]).status).toBe(
			0,
		);
		const agentBytes = readFileSync(agentTar);
		agentArtifact = [
			{
				kind: "agent",
				name: `${agentTop}.tar.gz`,
				size: agentBytes.length,
				sha256: opts.agent === "bad-hash" ? "0".repeat(64) : sha(agentBytes),
			},
		];
	}
	const manifest = Buffer.from(
		JSON.stringify({
			schema: 1,
			product: "wcws-control",
			version,
			channel: "stable",
			publishedAt: "2026-01-01T00:00:00.000Z",
			minimumFromVersion: "0.0.0",
			notes: "notes",
			migrationNotes: "none",
			artifacts: [
				{
					kind: "control",
					name: `${top}.tar.gz`,
					size: tarBytes.length,
					sha256: opts.badArtifact ? "0".repeat(64) : sha(tarBytes),
				},
				...agentArtifact,
			],
		}),
	);
	const sig = sign(null, manifest, opts.signer.priv).toString("base64");
	write(
		join(site, "release.json"),
		opts.tamper ? Buffer.from(manifest.toString().replace(version, "9.9.9")) : manifest,
	);
	if (!opts.noSig) write(join(site, "release.json.sig"), `${sig}\n`);
	// the installation
	const installed = opts.installed ?? "1.0.0";
	write(
		join(installDir, ".env"),
		`WCWS_VERSION=${installed}\nWCWS_UPDATE_MANIFEST_URL=https://rel.example.com/stable/release.json\n`,
		0o600,
	);
	write(join(installDir, "compose.yaml"), "name: x\n");
	write(join(installDir, "traefik/dynamic.yml"), "x: 0\n");
	write(join(installDir, "VERSION"), `${installed}\n`);
	write(join(installDir, "ARCH"), "amd64\n");
	const accepted = opts.licenseAccepted === undefined ? "2.0" : opts.licenseAccepted;
	if (accepted !== null)
		write(
			join(installDir, "license-accepted"),
			`version=${accepted}\naccepted_at=2026-01-01T00:00:00Z\n`,
		);
	write(join(installDir, "release-public-key.pem"), opts.pinned.pem);
	write(
		join(installDir, "backup-db.sh"),
		'#!/bin/sh\ntouch "$WCWS_INSTALL_DIR/backup-ran"\n',
		0o755,
	);
	for (const f of ["wcws-updater.sh", "lib.sh", "verify.sh"])
		write(
			join(installDir, f),
			readFileSync(join(RELEASE_SRC, f)),
			f === "wcws-updater.sh" ? 0o755 : 0o644,
		);
	mkdirSync(join(installDir, "updates"), { recursive: true });
	// stubs: no Docker, no network, "root"
	write(
		join(bin, "docker"),
		`#!/bin/sh
case "$1" in
info|load) exit 0 ;;
image) exit 0 ;;
inspect) v=$(grep '^WCWS_VERSION=' "$WCWS_INSTALL_DIR/.env" | cut -d= -f2); if [ "$v" = "$STUB_BAD_VERSION" ]; then echo unhealthy; else echo healthy; fi ;;
compose) for a in "$@"; do [ "$a" = "-q" ] && { echo cid; exit 0; }; done; exit 0 ;;
esac
`,
		0o755,
	);
	write(
		join(bin, "curl"),
		`#!/bin/sh
echo "$*" >>"$STUB_CURL_LOG"
hdr=""; prev=""
for a in "$@"; do
  case "$a" in https://*) url="$a" ;; esac
  [ "$prev" = "--dump-header" ] && hdr="$a"
  prev="$a"
done
if [ -n "$STUB_REDIRECT_FROM" ] && [ "$url" = "$STUB_REDIRECT_FROM" ]; then
  [ -n "$hdr" ] && printf 'HTTP/2 302 \\r\\nlocation: %s\\r\\n\\r\\n' "$STUB_REDIRECT_TO" >"$hdr"
  exit 0
fi
path="\${url%%\\?*}"
f="$STUB_SITE/$(basename "$path")"
[ -f "$f" ] || { echo "404" >&2; exit 22; }
cat "$f"
`,
		0o755,
	);
	write(
		join(bin, "getent"),
		`#!/bin/sh
for a in $STUB_RESOLVES; do echo "$a STREAM $2"; done
`,
		0o755,
	);
	write(join(bin, "id"), '#!/bin/sh\n[ "$1" = "-u" ] && echo 0 || exec /usr/bin/id "$@"\n', 0o755);
	write(join(bin, "chown"), "#!/bin/sh\nexit 0\n", 0o755);
	return {
		site,
		installDir,
		bin,
		env: {
			PATH: `${bin}:${process.env.PATH}`,
			WCWS_INSTALL_DIR: installDir,
			BERTH_BIN_DIR: join(dir, "usrbin"),
			STUB_SITE: site,
			STUB_BAD_VERSION: opts.badHealthFor ?? "none",
			STUB_CURL_LOG: join(dir, "curl.log"),
			STUB_RESOLVES: "93.184.216.34",
		},
	};
}

const updater = (f: Fixture, args: string) => sh(`${f.installDir}/wcws-updater.sh ${args}`, f.env);
const version = (f: Fixture) =>
	/WCWS_VERSION=(.*)/.exec(readFileSync(join(f.installDir, ".env"), "utf8"))?.[1];
const status = (f: Fixture) =>
	JSON.parse(readFileSync(join(f.installDir, "updates/status.json"), "utf8")) as {
		state: string;
		message: string;
	};

d("wcws-updater", () => {
	const good = keypair();

	it("installs a signed newer release: backs up, upgrades, reports healthy", () => {
		const f = fixture({ pinned: good, signer: good });
		const r = updater(f, "apply --yes");
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(version(f)).toBe("1.1.0");
		expect(existsSync(join(f.installDir, "backup-ran"))).toBe(true);
		expect(status(f).state).toBe("healthy");
	});

	it("stops when the licence text changed and nobody accepted it, and reports why", () => {
		const f = fixture({ pinned: good, signer: good, licenseAccepted: "1.0" });
		const r = updater(f, "apply --yes");
		expect(r.status).not.toBe(0);
		expect(version(f)).toBe("1.0.0");
		expect(existsSync(join(f.installDir, "backup-ran"))).toBe(false);
		expect(status(f).state).toBe("failed");
		expect(status(f).message).toMatch(/licence changed/);
	});

	it("treats an install with no licence record as not accepted, and continues once it is accepted", () => {
		const f = fixture({ pinned: good, signer: good, licenseAccepted: null });
		expect(updater(f, "apply --yes").status).not.toBe(0);
		const r = sh(`${f.installDir}/wcws-updater.sh apply --yes`, {
			...f.env,
			BERTH_ACCEPT_LICENSE: "1",
		});
		expect(r.status, r.stdout + r.stderr).toBe(0);
		expect(version(f)).toBe("1.1.0");
		const record = readFileSync(join(f.installDir, "license-accepted"), "utf8");
		expect(record).toMatch(/^version=2\.0$/m);
		expect(record).toMatch(/^accepted_at=\d{4}-/m);
	});

	it("refuses an unsigned release (no signature file)", () => {
		const f = fixture({ pinned: good, signer: good, noSig: true });
		expect(updater(f, "apply --yes").status).not.toBe(0);
		expect(version(f)).toBe("1.0.0");
	});

	it("refuses a manifest that was changed after signing", () => {
		const f = fixture({ pinned: good, signer: good, tamper: true });
		const r = updater(f, "apply --yes");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toMatch(/signature/);
		expect(version(f)).toBe("1.0.0");
	});

	it("refuses a release signed by a key that is not pinned", () => {
		const f = fixture({ pinned: good, signer: keypair() });
		expect(updater(f, "apply --yes").status).not.toBe(0);
		expect(version(f)).toBe("1.0.0");
	});

	it("refuses a package whose digest is not the signed one", () => {
		const f = fixture({ pinned: good, signer: good, badArtifact: true });
		const r = updater(f, "apply --yes");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toMatch(/SHA-256/);
		expect(version(f)).toBe("1.0.0");
	});

	it("refuses a downgrade without the operator flag", () => {
		const f = fixture({ pinned: good, signer: good, version: "1.1.0", installed: "2.0.0" });
		const r = updater(f, "apply --yes");
		expect(r.status).not.toBe(0);
		expect(r.stderr).toMatch(/downgrade/);
		expect(version(f)).toBe("2.0.0");
	});

	it("rolls back to the previous release when the new one does not become healthy", () => {
		const f = fixture({ pinned: good, signer: good, badHealthFor: "1.1.0" });
		const r = updater(f, "apply --yes");
		expect(r.status).not.toBe(0);
		expect(version(f)).toBe("1.0.0");
		expect(status(f).state).toBe("rolled_back");
	});

	it("acts on a request file from the control plane only when its digest matches the signed manifest", async () => {
		const f = fixture({ pinned: good, signer: good });
		const digest = sha(readFileSync(join(f.site, "release.json")));
		await writeUpdateRequest(join(f.installDir, "updates"), {
			version: "1.1.0",
			manifestSha256: "f".repeat(64),
			now: new Date(),
		});
		expect(updater(f, "apply --from-request").status).not.toBe(0);
		expect(version(f)).toBe("1.0.0");
		expect(existsSync(join(f.installDir, "updates/request.json"))).toBe(false);
		await writeUpdateRequest(join(f.installDir, "updates"), {
			version: "1.1.0",
			manifestSha256: digest,
			now: new Date(),
		});
		const ok = updater(f, "apply --from-request");
		expect(ok.status, ok.stdout + ok.stderr).toBe(0);
		expect(version(f)).toBe("1.1.0");
	});

	it("ignores a malformed request", () => {
		const f = fixture({ pinned: good, signer: good });
		write(join(f.installDir, "updates/request.json"), '{"version":"1.1.0","cmd":"rm -rf /"}');
		expect(updater(f, "apply --from-request").status).not.toBe(0);
		expect(version(f)).toBe("1.0.0");
	});

	it("reports an update with check and says up to date otherwise", () => {
		const f = fixture({ pinned: good, signer: good });
		expect(updater(f, "check").status).toBe(10);
		const same = fixture({ pinned: good, signer: good, version: "1.1.0", installed: "1.1.0" });
		expect(updater(same, "check").status).toBe(0);
	});

	describe("host resolution", () => {
		const calls = (f: Fixture) => {
			const log = join(f.installDir, "..", "curl.log");
			return existsSync(log) ? readFileSync(log, "utf8") : "";
		};
		const checkWith = (f: Fixture, resolves: string) =>
			sh(`${f.installDir}/wcws-updater.sh check`, { ...f.env, STUB_RESOLVES: resolves });

		it("pins the connection to the address it checked, once per host", () => {
			const f = fixture({ pinned: good, signer: good });
			expect(checkWith(f, "93.184.216.34").status).toBe(10);
			expect(calls(f)).toContain("--resolve rel.example.com:443:93.184.216.34");
			expect(calls(f)).not.toContain("--location");
		});

		it.each([
			["loopback", "127.0.0.1"],
			["private", "10.1.2.3"],
			["private 172.16", "172.16.0.9"],
			["private 192.168", "192.168.1.1"],
			["link-local metadata", "169.254.169.254"],
			["Alibaba metadata", "100.100.100.200"],
			["Azure wire server", "168.63.129.16"],
			["Oracle metadata", "192.0.0.192"],
			["CGNAT", "100.64.0.1"],
			["unspecified", "0.0.0.0"],
			["IPv6 loopback", "::1"],
			["IPv6 unique local", "fd00:ec2::254"],
			["IPv6 link-local", "fe80::1"],
			["IPv4-mapped IPv6 private", "::ffff:10.0.0.1"],
			["no answer at all", ""],
		])("refuses a manifest host that resolves to %s and never starts curl", (_name, address) => {
			const f = fixture({ pinned: good, signer: good });
			const r = checkWith(f, address);
			expect(r.status).not.toBe(0);
			expect(r.status).not.toBe(10);
			expect(`${r.stdout}${r.stderr}`).toMatch(/refusing it/);
			expect(calls(f)).toBe("");
		});

		it("refuses a host with one forbidden address among public ones", () => {
			const f = fixture({ pinned: good, signer: good });
			const r = checkWith(f, "93.184.216.34 10.0.0.5");
			expect(r.status).not.toBe(10);
			expect(calls(f)).toBe("");
		});

		it("accepts a public IPv6 address", () => {
			const f = fixture({ pinned: good, signer: good });
			expect(checkWith(f, "2606:2800:220:1:248:1893:25c8:1946").status).toBe(10);
		});

		describe("redirects", () => {
			const from = "https://rel.example.com/stable/release.json";
			const withRedirect = (f: Fixture, to: string) =>
				sh(`${f.installDir}/wcws-updater.sh check`, {
					...f.env,
					STUB_REDIRECT_FROM: from,
					STUB_REDIRECT_TO: to,
				});
			// What GitHub really answers for a release download: a long signed address with a query string.
			const signed = `https://assets.example.com/release-asset/123/release.json?sp=r&sv=2018-11-09&sr=b&spr=https&se=2026-11-17T07%3A05%3A04Z&rscd=attachment%3B+filename%3Drelease.json&rsct=application%2Foctet-stream&sig=${"a1b2c3%2B%3D".repeat(40)}`;

			it("follows a redirect to a long signed address and still pins its host", () => {
				const f = fixture({ pinned: good, signer: good });
				expect(signed.length).toBeGreaterThan(512);
				expect(withRedirect(f, signed).status).toBe(10);
				expect(calls(f)).toContain("--resolve assets.example.com:443:93.184.216.34");
			});

			it.each([
				["plain http", "http://assets.example.com/release.json"],
				["user information", "https://user:pw@assets.example.com/release.json"],
				["a fragment", "https://assets.example.com/release.json#x"],
				["command substitution in the query", "https://assets.example.com/release.json?a=$(id)"],
				["a backtick in the query", "https://assets.example.com/release.json?a=`id`"],
				["a semicolon in the query", "https://assets.example.com/release.json?a=b;c"],
				[
					"an address over the length limit",
					`https://assets.example.com/release.json?a=${"b".repeat(2100)}`,
				],
			])("refuses a redirect to %s", (_name, to) => {
				const f = fixture({ pinned: good, signer: good });
				const r = withRedirect(f, to);
				expect(r.status).not.toBe(0);
				expect(r.status).not.toBe(10);
				expect(`${r.stdout}${r.stderr}`).toMatch(/not an acceptable https URL/);
			});
		});
	});

	describe("fetch-agent", () => {
		const fetchAgent = (f: Fixture) => {
			const dest = join(f.installDir, "agent-work");
			return { dest, r: updater(f, `fetch-agent ${dest}`) };
		};
		const extracted = (dest: string) =>
			join(dest, "berth-agent-1.1.0-linux-amd64/install-agent.sh");

		it("downloads the agent package of the installed version and extracts it after the signed checks", () => {
			const f = fixture({ pinned: good, signer: good, installed: "1.1.0", agent: "good" });
			const { dest, r } = fetchAgent(f);
			expect(r.status, r.stdout + r.stderr).toBe(0);
			expect(existsSync(extracted(dest))).toBe(true);
			// Nothing is printed on stdout: the caller finds the package from the version and the CPU.
			expect(r.stdout).toBe("");
		});

		it("refuses an agent package of another version than the control plane that is installed", () => {
			const f = fixture({ pinned: good, signer: good, installed: "1.0.0", agent: "good" });
			const { dest, r } = fetchAgent(f);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toMatch(/must match the control plane/);
			expect(existsSync(extracted(dest))).toBe(false);
		});

		it("refuses a package that does not match the SHA-256 in the signed manifest", () => {
			const f = fixture({ pinned: good, signer: good, installed: "1.1.0", agent: "bad-hash" });
			const { dest, r } = fetchAgent(f);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toMatch(/does not match the SHA-256/);
			expect(existsSync(extracted(dest))).toBe(false);
		});

		it("refuses a release that lists no agent package", () => {
			const f = fixture({ pinned: good, signer: good, installed: "1.1.0" });
			const { r } = fetchAgent(f);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toMatch(/lists no agent package/);
		});

		it("refuses a manifest that the pinned key did not sign, so nothing is read from it", () => {
			const f = fixture({ pinned: good, signer: keypair(), installed: "1.1.0", agent: "good" });
			const { dest, r } = fetchAgent(f);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toMatch(/signature/);
			expect(existsSync(extracted(dest))).toBe(false);
		});
	});
});
