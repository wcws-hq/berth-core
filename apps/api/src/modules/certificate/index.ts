import type { Deps } from "../../deps";
import { defineModule } from "../../module";
import { CertificateMonitor, type CertificateMonitorOptions } from "./monitor";
import { certificateRouter } from "./router";

export const module = defineModule({ name: "certificate", router: certificateRouter });

/** Start the hourly expiry check. Call once at startup; `await monitor.stop()` on shutdown. */
export function startCertificateMonitor(
	deps: Pick<Deps, "db">,
	options: Partial<CertificateMonitorOptions> = {},
): CertificateMonitor {
	const monitor = new CertificateMonitor(deps.db, options);
	monitor.start();
	return monitor;
}
