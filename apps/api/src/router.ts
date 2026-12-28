import { modules } from "./modules";
import { router } from "./trpc";

type Modules = typeof modules;
type Routers = { [M in Modules[number] as M["name"]]: M["router"] };

function compose(): Routers {
	const seen = new Set<string>();
	const record: Record<string, unknown> = {};
	for (const m of modules) {
		if (seen.has(m.name)) throw new Error(`duplicate API module name: ${m.name}`);
		seen.add(m.name);
		record[m.name] = m.router;
	}
	return record as Routers;
}

export const appRouter = router(compose());
export type AppRouter = typeof appRouter;
