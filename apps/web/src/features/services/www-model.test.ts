import { describe, expect, it } from "vitest";
import {
	looksLikeBareDomain,
	suggestedWwwRedirect,
	wwwCounterpart,
	wwwNoteHost,
} from "./routing-model";

describe("looksLikeBareDomain", () => {
	it.each([
		"example.com",
		"foo.co",
		"example.co.uk",
		"example.com.au",
		"Example.COM",
		" example.org ",
	])("accepts %s", (host) => {
		expect(looksLikeBareDomain(host)).toBe(true);
	});

	it.each([
		"www.example.com",
		"1.2.3.4",
		"localhost",
		"*.example.com",
		"a.b.example.com",
		"shop.example.com",
		"example",
		"",
		"printer.local",
		"db.internal",
		"example.com:8080",
		"example..com",
		"foo.co.uk.example.com",
	])("rejects %s", (host) => {
		expect(looksLikeBareDomain(host)).toBe(false);
	});
});

describe("wwwCounterpart", () => {
	it("pairs a bare name with its www name and the other way round", () => {
		expect(wwwCounterpart("example.com")).toBe("www.example.com");
		expect(wwwCounterpart("www.example.com")).toBe("example.com");
		expect(wwwCounterpart("shop.example.com")).toBe("www.shop.example.com");
		expect(wwwCounterpart(" Example.com ")).toBe("www.example.com");
	});

	it("has none for an IP, a wildcard, a single label or an internal name", () => {
		for (const host of ["1.2.3.4", "*.example.com", "localhost", "app.internal", "", "www.com"]) {
			expect(wwwCounterpart(host)).toBeNull();
		}
	});
});

describe("wwwNoteHost", () => {
	it("names the first listed bare domain only while www is sent to the bare name", () => {
		const hosts = ["shop.example.com", "example.com", "other.org"];
		expect(wwwNoteHost(hosts, "to-root")).toBe("example.com");
		expect(wwwNoteHost(hosts, "to-www")).toBeNull();
		expect(wwwNoteHost(hosts, "none")).toBeNull();
		expect(wwwNoteHost(["shop.example.com", "1.2.3.4"], "to-root")).toBeNull();
	});
});

describe("suggestedWwwRedirect", () => {
	it("turns the redirect on for a bare domain only when it is off", () => {
		expect(suggestedWwwRedirect("example.com", "none")).toBe("to-root");
		expect(suggestedWwwRedirect("example.com", "to-www")).toBe("to-www");
		expect(suggestedWwwRedirect("example.com", "to-root")).toBe("to-root");
	});

	it("leaves it alone for anything that is not a bare domain", () => {
		expect(suggestedWwwRedirect("shop.example.com", "none")).toBe("none");
		expect(suggestedWwwRedirect("1.2.3.4", "none")).toBe("none");
	});
});
