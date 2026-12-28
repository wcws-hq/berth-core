import { z } from "zod";

/** Fixed palette: the UI maps each name to a colour, so a tag can never carry arbitrary CSS. */
export const TAG_COLORS = [
	"slate",
	"red",
	"orange",
	"amber",
	"green",
	"teal",
	"blue",
	"violet",
	"pink",
] as const;
export const TagColorSchema = z.enum(TAG_COLORS);
export type TagColor = z.infer<typeof TagColorSchema>;

export const TagNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(32)
	.regex(/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u, "letters, digits, space, dot, dash and underscore");

export const MAX_TAGS_PER_PROJECT = 10;
