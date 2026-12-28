/**
 * Name prefix of an image built on the node that runs it. Such an image is never pushed or pulled:
 * it exists only in that node's engine, so no registry, credentials or allowlist apply to it.
 * No user-supplied image source may use it (see `ImageSourceSchema`).
 */
export const LOCAL_IMAGE_PREFIX = "localhost/wcws-local/";

export function isLocalImage(ref: string): boolean {
	return ref.startsWith(LOCAL_IMAGE_PREFIX);
}

/**
 * The image reference with a tag. A name with neither a tag nor a digest means "the latest tag" to a person, but the
 * Docker Engine API pulls EVERY tag of the repository for such a name, a disk and bandwidth drain. `node` becomes
 * `node:latest`; `registry:5000/app`, whose colon belongs to the host, becomes `registry:5000/app:latest`; a digest
 * reference is left alone.
 */
export function normalizeImageReference(image: string): string {
	if (image.includes("@")) return image;
	const last = image.slice(image.lastIndexOf("/") + 1);
	return last.includes(":") ? image : `${image}:latest`;
}
