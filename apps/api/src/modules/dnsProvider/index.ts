import { defineModule } from "../../module";
import { dnsProviderRouter } from "./router";

export { createRecordsForService, recordsAfterSave } from "./auto";
export { DnsRecords, hostsToFix } from "./records";
export { serviceDnsRouter } from "./service-router";

export const module = defineModule({ name: "dnsProvider", router: dnsProviderRouter });
