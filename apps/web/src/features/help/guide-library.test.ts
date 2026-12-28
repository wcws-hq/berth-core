import { describe, expect, it } from "vitest";
import { buildLibrary } from "./guide-library";

const guide = (title: string, order: number, body = "Intro.") =>
	`---\ntitle: ${title}\nsummary: About ${title}.\norder: ${order}\ntags: [one, two]\naudience: beginner\n---\n${body}\n`;

const FILES = {
	"../../../../../docs/help/apps/domains.md": guide("Domains", 20, "## Add one\nUse {{app}}."),
	"../../../../../docs/help/apps/images.md": guide("Images", 10),
	"../../../../../docs/help/getting-started/welcome.md": guide("Welcome to {{app}}", 10),
	"../../../../../docs/help/operate/backups.md": guide("Backups", 10),
};

describe("buildLibrary", () => {
	it("orders guides by section, then order number", () => {
		const library = buildLibrary(FILES, "Acme Deploy");
		expect(library.guides.map((g) => g.path)).toEqual([
			"getting-started/welcome",
			"apps/images",
			"apps/domains",
			"operate/backups",
		]);
		expect(library.bySection("apps").map((g) => g.slug)).toEqual(["images", "domains"]);
	});

	it("substitutes the product name in title, body and search text", () => {
		const library = buildLibrary(FILES, "Acme Deploy");
		const welcome = library.find("getting-started", "welcome");
		expect(welcome?.title).toBe("Welcome to Acme Deploy");
		const domains = library.find("apps", "domains");
		expect(domains?.body).toContain("Use Acme Deploy.");
		expect(domains?.text).toContain("Use Acme Deploy.");
		expect(domains?.headings.map((h) => h.id)).toEqual(["add-one"]);
	});

	it("reads front matter into the guide", () => {
		const domains = buildLibrary(FILES, "X").find("apps", "domains");
		expect(domains).toMatchObject({
			summary: "About Domains.",
			order: 20,
			tags: ["one", "two"],
			audience: "beginner",
			section: "apps",
			slug: "domains",
		});
		expect(domains?.minutes).toBe(1);
	});

	it("finds neighbours across sections", () => {
		const library = buildLibrary(FILES, "X");
		const images = library.find("apps", "images");
		if (!images) throw new Error("guide missing");
		const { previous, next } = library.neighbors(images);
		expect(previous?.path).toBe("getting-started/welcome");
		expect(next?.path).toBe("apps/domains");
		const first = library.guides[0];
		const last = library.guides.at(-1);
		if (!first || !last) throw new Error("no guides");
		expect(library.neighbors(first).previous).toBeUndefined();
		expect(library.neighbors(last).next).toBeUndefined();
	});

	it("ignores files that are not guides of a known section", () => {
		const library = buildLibrary(
			{
				"../../../../../docs/help/README.md": "x",
				"../../../../../docs/help/misc/a.md": guide("A", 10),
				"../../../../../docs/help/apps/Not_Kebab.md": guide("B", 10),
				"../../../../../docs/help/apps/ok.md": guide("Ok", 10),
			},
			"X",
		);
		expect(library.guides.map((g) => g.path)).toEqual(["apps/ok"]);
	});

	it("still shows a guide with missing or broken front matter", () => {
		const library = buildLibrary(
			{
				"../../../../../docs/help/apps/plain-file.md": "Just a body.",
				"../../../../../docs/help/apps/later.md": guide("Later", 10),
			},
			"X",
		);
		const plain = library.find("apps", "plain-file");
		expect(plain).toMatchObject({ title: "Plain file", summary: "", order: 1000, tags: [] });
		expect(library.guides.map((g) => g.slug)).toEqual(["later", "plain-file"]);
	});

	it("is empty, not broken, when there are no guides", () => {
		const library = buildLibrary({}, "X");
		expect(library.guides).toEqual([]);
		expect(library.bySection("operate")).toEqual([]);
		expect(library.find("apps", "x")).toBeUndefined();
	});
});
