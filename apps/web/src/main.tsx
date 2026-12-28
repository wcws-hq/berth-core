import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router/dom";
import { router } from "@/app/routes";
import { AppErrorBoundary } from "@/app/shell/ErrorBoundary";
import { reloadForNewVersion } from "@/app/stale-assets";
import "@/styles/index.css";

// A page file that no longer exists means this tab predates an upgrade: reload once instead of showing an error.
window.addEventListener("vite:preloadError", (event) => {
	if (reloadForNewVersion()) event.preventDefault();
});

const container = document.getElementById("root");
if (!container) throw new Error("Missing #root element");

createRoot(container).render(
	<StrictMode>
		<AppErrorBoundary>
			<RouterProvider router={router} />
		</AppErrorBoundary>
	</StrictMode>,
);
