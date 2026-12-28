// Copyright Sohaib Khan | https://sohaib.com | sbwcws | 2026
// SPDX-License-Identifier: Apache-2.0

/** Form validation checks PEM labels, not cryptographic content. */
export function testKeyPem(label: string, body = "TEST"): string {
	return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----`;
}
