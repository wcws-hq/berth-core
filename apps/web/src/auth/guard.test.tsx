import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RedirectIfAuthenticated, RequireAuth, resolveGuard, safeNext } from "./guard";
import type { AuthStatus } from "./session";

const session = vi.hoisted(() => ({
	status: "loading" as AuthStatus,
	refetch: vi.fn(),
}));

vi.mock("./session", () => ({
	useAuthSession: () => ({
		status: session.status,
		session: null,
		user: null,
		error: null,
		refetch: session.refetch,
	}),
}));

function Where() {
	const l = useLocation();
	return <p data-testid="where">{`${l.pathname}${l.search}`}</p>;
}

function renderAt(path: string) {
	return render(
		<MemoryRouter initialEntries={[path]}>
			<Routes>
				<Route element={<RedirectIfAuthenticated />}>
					<Route
						path="/sign-in"
						element={
							<>
								<h1>sign-in page</h1>
								<Where />
							</>
						}
					/>
				</Route>
				<Route element={<RequireAuth />}>
					<Route
						path="/projects"
						element={
							<>
								<h1>projects page</h1>
								<Where />
							</>
						}
					/>
					<Route path="/deployments/:id" element={<h1>deployment page</h1>} />
				</Route>
			</Routes>
		</MemoryRouter>,
	);
}

beforeEach(() => {
	session.status = "loading";
	session.refetch.mockReset();
});

describe("resolveGuard", () => {
	it("waits while the session is loading", () => {
		expect(resolveGuard("loading", "/projects", "")).toEqual({ kind: "wait" });
	});

	it("allows an authenticated session", () => {
		expect(resolveGuard("authenticated", "/projects", "")).toEqual({ kind: "allow" });
	});

	it("redirects an anonymous visitor to sign-in and remembers the destination", () => {
		expect(resolveGuard("unauthenticated", "/deployments/dpl_8fK2x", "?tab=logs")).toEqual({
			kind: "redirect",
			to: "/sign-in?next=%2Fdeployments%2Fdpl_8fK2x%3Ftab%3Dlogs",
		});
	});

	it("does not add next for the root path", () => {
		expect(resolveGuard("unauthenticated", "/", "")).toEqual({ kind: "redirect", to: "/sign-in" });
	});

	it("reports a failed session check instead of treating it as signed out", () => {
		expect(resolveGuard("error", "/projects", "")).toEqual({ kind: "error" });
	});
});

describe("safeNext", () => {
	it("accepts same-origin paths", () => {
		expect(safeNext("/deployments?tab=logs")).toBe("/deployments?tab=logs");
	});

	it.each([
		["//evil.example", "protocol-relative URL"],
		["https://evil.example/x", "absolute URL"],
		["/\\evil.example", "backslash trick"],
		["javascript:alert(1)", "script URL"],
		["/sign-in?next=/x", "sign-in loop"],
		["/\t/evil.example", "tab inside a protocol-relative path"],
		["/\n/evil.example", "newline"],
		["/\u0000/evil.example", "NUL"],
		["/.//evil.example", "double slash after dot segments"],
		["/a/..//evil.example", "double slash after parent segment"],
		["", "empty"],
	])("falls back for %s (%s)", (value) => {
		expect(safeNext(value)).toBe("/");
	});

	it("falls back for null and undefined", () => {
		expect(safeNext(null)).toBe("/");
		expect(safeNext(undefined, "/projects")).toBe("/projects");
	});
});

describe("RequireAuth", () => {
	it("shows a boot screen during the first session check", () => {
		renderAt("/projects");
		expect(screen.getByRole("status", { name: /loading session/i })).toBeTruthy();
		expect(screen.queryByText("projects page")).toBeNull();
	});

	it("redirects anonymous users to /sign-in with the original URL in next", () => {
		session.status = "unauthenticated";
		renderAt("/deployments/dpl_8fK2x");
		expect(screen.getByText("sign-in page")).toBeTruthy();
		expect(screen.getByTestId("where").textContent).toBe(
			"/sign-in?next=%2Fdeployments%2Fdpl_8fK2x",
		);
	});

	it("renders the page for an authenticated session", () => {
		session.status = "authenticated";
		renderAt("/projects");
		expect(screen.getByText("projects page")).toBeTruthy();
	});

	it("keeps the page mounted when a later background refetch reports loading", () => {
		session.status = "authenticated";
		const view = renderAt("/projects");
		session.status = "loading";
		view.rerender(
			<MemoryRouter initialEntries={["/projects"]}>
				<Routes>
					<Route element={<RequireAuth />}>
						<Route path="/projects" element={<h1>projects page</h1>} />
					</Route>
				</Routes>
			</MemoryRouter>,
		);
		expect(screen.getByText("projects page")).toBeTruthy();
	});

	it("offers a retry when the session check itself failed", () => {
		session.status = "error";
		renderAt("/projects");
		expect(screen.getByRole("alert").textContent).toMatch(/could not reach the control plane/i);
		screen.getByRole("button", { name: /try again/i }).click();
		expect(session.refetch).toHaveBeenCalledOnce();
	});
});

describe("RedirectIfAuthenticated", () => {
	it("shows the sign-in page to anonymous visitors", () => {
		session.status = "unauthenticated";
		renderAt("/sign-in");
		expect(screen.getByText("sign-in page")).toBeTruthy();
	});

	it("sends a signed-in user to a safe next target", () => {
		session.status = "authenticated";
		renderAt("/sign-in?next=%2Fprojects");
		expect(screen.getByText("projects page")).toBeTruthy();
	});

	it("ignores an unsafe next target", () => {
		session.status = "authenticated";
		render(
			<MemoryRouter initialEntries={["/sign-in?next=%2F%2Fevil.example"]}>
				<Routes>
					<Route element={<RedirectIfAuthenticated />}>
						<Route path="/sign-in" element={<h1>sign-in page</h1>} />
					</Route>
					<Route path="/" element={<Where />} />
				</Routes>
			</MemoryRouter>,
		);
		expect(screen.getByTestId("where").textContent).toBe("/");
	});
});
