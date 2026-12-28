import type { SpecForm } from "../spec-form";

export interface SectionProps {
	form: SpecForm;
	onChange: (next: SpecForm) => void;
}
