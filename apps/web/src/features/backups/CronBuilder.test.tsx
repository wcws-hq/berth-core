import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { CronPicker } from "./CronBuilder";
import type { CronPolicy } from "./cron-model";

function Harness({ initial, policy }: { initial: string; policy?: CronPolicy }) {
	const [value, setValue] = useState(initial);
	return (
		<>
			<CronPicker value={value} onChange={setValue} {...(policy ? { policy } : {})} />
			<output data-testid="expr">{value}</output>
		</>
	);
}

const expr = () => screen.getByTestId("expr").textContent;

describe("CronPicker", () => {
	it("describes the expression in words and lists the next three runs", () => {
		render(<Harness initial="30 2 * * *" />);
		expect(screen.getByText("Every day at 02:30 UTC")).toBeTruthy();
		expect(screen.getAllByText(/UTC$/).length).toBeGreaterThanOrEqual(3);
	});

	it("builds a weekly expression from the preset controls", async () => {
		const user = userEvent.setup();
		render(<Harness initial="30 2 * * *" />);
		await user.click(screen.getByRole("combobox", { name: /Frequency/ }));
		await user.click(await screen.findByRole("option", { name: "Every week" }));
		expect(expr()).toBe("30 2 * * 1");
		expect(screen.getByText("Every Monday at 02:30 UTC")).toBeTruthy();
	});

	it("keeps a custom expression editable and refuses one that fires too often", async () => {
		const user = userEvent.setup();
		render(<Harness initial="30 2 * * *" />);
		await user.click(screen.getByRole("combobox", { name: /Frequency/ }));
		await user.click(await screen.findByRole("option", { name: "Custom cron" }));
		const input = screen.getByLabelText("Cron expression");
		await user.clear(input);
		await user.type(input, "* * * * *");
		expect(await screen.findByText(/more often than every 5 minutes/)).toBeTruthy();
		await user.clear(input);
		await user.type(input, "0 3 * * 1-5");
		expect(await screen.findByText("Every weekday at 03:00 UTC")).toBeTruthy();
		expect(expr()).toBe("0 3 * * 1-5");
	});

	it("opens in custom mode for an expression no preset produces", () => {
		render(<Harness initial="*/20 9-17 * * 1-5" />);
		expect(screen.getByLabelText("Cron expression")).toBeTruthy();
		expect(screen.getByText("Custom schedule")).toBeTruthy();
	});

	it("accepts every minute under a one minute policy and says so in words", () => {
		render(<Harness initial="* * * * *" policy={{ minIntervalMs: 60_000, noun: "Schedules" }} />);
		expect(screen.getByText("Every minute")).toBeTruthy();
		expect(screen.queryByText(/cannot be scheduled/)).toBeNull();
	});

	it("names the policy noun in the refusal", () => {
		render(<Harness initial="* * * * *" policy={{ minIntervalMs: 120_000, noun: "Jobs" }} />);
		expect(
			screen.getByText("Jobs cannot be scheduled more often than every 2 minutes."),
		).toBeTruthy();
	});
});
