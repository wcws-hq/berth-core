import { isIP } from "node:net";
import type { Readable } from "node:stream";
import type { DumpRef } from "@wcws/shared";
import { dumpUrl } from "./connection";
import { downloadStream } from "./download";
import type { TlsClientOptions } from "./http";
import { type ProbeNetwork, validatedAddresses } from "./probe";

/**
 * The hosts-file entry that pins an import source's name to the address this node checked. Cloud metadata addresses
 * are never allowed, private ones only when the control plane said so; every address the name stands for must pass.
 * The container then connects to the address that was checked, so the name cannot answer differently later (DNS
 * rebinding). An IP literal needs no entry. Throws `POLICY_VIOLATION` when an address is not allowed.
 */
export async function pinnedSourceHosts(
	network: ProbeNetwork,
	source: { host: string; allowPrivate: boolean } | undefined,
): Promise<string[]> {
	if (!source) return [];
	const addresses = await validatedAddresses(network, source.host, source.allowPrivate);
	if (isIP(source.host) !== 0) return [];
	const [address] = addresses;
	return address ? [`${source.host.toLowerCase()}:${address}`] : [];
}

/** Opens the download of an uploaded dump as a stream that fails unless it carries exactly the granted bytes. */
export type DumpOpener = (dump: DumpRef, signal: AbortSignal) => Promise<Readable>;

/**
 * The agent's side of an import from a dump file: the file is fetched over mTLS with the grant the control plane
 * signed into the command, and streamed straight into the job's volume, never onto this node's own disk.
 */
export function createDumpOpener(options: {
	gatewayUrl: string;
	/** Read per download, so a renewed certificate is picked up. */
	tls: () => TlsClientOptions;
}): DumpOpener {
	return (dump, signal) =>
		downloadStream(dumpUrl(options.gatewayUrl, dump.grantId), options.tls(), {
			sizeBytes: dump.sizeBytes,
			sha256: dump.sha256,
			signal,
			what: "dump",
		});
}
