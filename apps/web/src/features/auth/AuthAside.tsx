import { CodeBlock } from "@/ui/code-block";
import { DeployTimeline } from "@/ui/deploy-timeline";
import { WordReveal } from "@/ui/text-motion";

const SPEC_EXAMPLE = `name: storefront-api
runtime: any            # docker node or kubernetes cluster
source:
  git: github.com/halloran-supply/storefront
  branch: main
domains: [shop.halloran.supply]
strategy: { type: rolling, autoRollback: true }
security: { user: 10001, readOnlyRoot: true }`;

const FACTS = [
	["One spec", "The same definition runs on a Docker node or a Kubernetes cluster."],
	["Signed commands", "Agents only execute Ed25519-signed, short-lived operations."],
	["Audited", "Every mutation and every secret reveal lands in a hash-chained log."],
] as const;

/** Right-hand context panel on the auth screens. Decorative: hidden from the narrow layout. */
export function AuthAside() {
	return (
		<aside
			aria-label="About Berth"
			className="relative hidden flex-col justify-between overflow-hidden border-l bg-surface-1 px-12 py-14 lg:flex xl:px-16"
		>
			<div className="max-w-xl">
				<p className="eyebrow mb-5">Deployment control plane</p>
				<h2 className="text-balance text-[2.5rem] leading-[1.08] font-semibold tracking-tighter text-fg">
					<WordReveal text="Ship to Docker and Kubernetes from one spec." rise />
				</h2>
				<dl className="mt-10 divide-y divide-line">
					{FACTS.map(([term, detail]) => (
						<div key={term} className="grid grid-cols-[8.5rem_1fr] gap-4 py-3.5">
							<dt className="text-[13px] font-medium text-fg">{term}</dt>
							<dd className="text-[13px] leading-relaxed text-muted">{detail}</dd>
						</div>
					))}
				</dl>
			</div>

			<div className="mt-12 max-w-xl space-y-5">
				<CodeBlock code={SPEC_EXAMPLE} language="yaml" title="storefront-api.yaml" />
				<div>
					<p className="eyebrow mb-3">Example pipeline</p>
					<DeployTimeline status="deploying" orientation="horizontal" size="compact" />
				</div>
			</div>
		</aside>
	);
}
