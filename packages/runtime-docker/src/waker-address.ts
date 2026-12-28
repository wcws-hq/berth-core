import { isIP } from "node:net";
import type { WakerAddress } from "@wcws/runtime";
import { AppError } from "@wcws/shared";

/** The address to connect to for a service bound on `bindAddress` of this machine. */
export function loopbackOf(bindAddress: string): string {
	if (bindAddress === "0.0.0.0") return "127.0.0.1";
	if (bindAddress === "::") return "::1";
	return bindAddress;
}

export type WakerAddressInput = {
	port: number;
	/** `process.platform` of the agent. */
	platform: string;
	/** `OperatingSystem` from the engine's info, e.g. "Docker Desktop". */
	engineOs: string;
	/** Gateways of the edge network's subnets. */
	gateways: readonly string[];
};

/**
 * Where the waker listens and how the proxy container dials it, never on a public interface.
 *
 * - Docker Desktop and any engine that runs in a VM (macOS, Windows, WSL integration): the proxy reaches the host as
 *   `host.docker.internal`, which arrives on the host's loopback, so the waker binds 127.0.0.1.
 * - A Linux engine: the host is the gateway of the proxy's own bridge network. The waker binds exactly that address,
 *   so it answers on the bridge and on nothing else, and the proxy needs no extra configuration.
 */
export function wakerAddressFor(input: WakerAddressInput): WakerAddress {
	if (input.platform !== "linux" || /docker desktop/i.test(input.engineOs)) {
		return { bindHost: "127.0.0.1", proxyUrl: `http://host.docker.internal:${input.port}` };
	}
	const gateway = input.gateways.find((g) => isIP(g) === 4);
	if (!gateway) {
		throw new AppError(
			"RUNTIME_ERROR",
			"The edge network has no IPv4 gateway, so the waker has no address the proxy can reach.",
		);
	}
	return { bindHost: gateway, proxyUrl: `http://${gateway}:${input.port}` };
}
