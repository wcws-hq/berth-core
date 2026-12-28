import { QueryClientProvider } from "@tanstack/react-query";
import { MotionConfig } from "motion/react";
import { type ReactNode, useState } from "react";
import { BrandingEffects } from "@/features/branding/BrandingEffects";
import { makeQueryClient, TRPCProvider, trpcClient } from "@/lib/trpc";
import { Toaster } from "@/ui/toast";
import { TooltipProvider } from "@/ui/tooltip";

export function Providers({ children }: { children: ReactNode }) {
	const [queryClient] = useState(makeQueryClient);
	return (
		<QueryClientProvider client={queryClient}>
			<TRPCProvider trpcClient={trpcClient} queryClient={queryClient}>
				<MotionConfig reducedMotion="user">
					<TooltipProvider>
						<BrandingEffects />
						{children}
						<Toaster />
					</TooltipProvider>
				</MotionConfig>
			</TRPCProvider>
		</QueryClientProvider>
	);
}
