import { MAX_PEM_FILE_BYTES } from "./certificate-model";

/** Reads a chosen PEM file as text. The content goes to the caller's state and nowhere else. */
export function readPemFile(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		if (file.size > MAX_PEM_FILE_BYTES) {
			reject(new Error(`${file.name} is larger than ${MAX_PEM_FILE_BYTES / 1024} KiB.`));
			return;
		}
		const reader = new FileReader();
		reader.onload = () =>
			typeof reader.result === "string"
				? resolve(reader.result)
				: reject(new Error(`Could not read ${file.name}.`));
		reader.onerror = () => reject(new Error(`Could not read ${file.name}.`));
		reader.readAsText(file);
	});
}
