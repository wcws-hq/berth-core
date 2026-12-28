// Copyright Sohaib Khan | https://sohaib.com | sbwcws | 2026
// SPDX-License-Identifier: Apache-2.0

import { createCertificateAuthority, createServerCertificate } from "@wcws/crypto";

const ca = await createCertificateAuthority({ commonName: "Docker runtime test CA" });
function issueCertificate() {
	return createServerCertificate({
		caCertPem: ca.certPem,
		caKeyPem: ca.privateKeyPem,
		hosts: ["app.example.com"],
		validityDays: 1,
	});
}

export const { certPem: CERT_A, privateKeyPem: KEY_A } = await issueCertificate();
export const { certPem: CERT_B, privateKeyPem: KEY_B } = await issueCertificate();
