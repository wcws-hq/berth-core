---

title: Custom certificates
summary: Upload your own TLS certificate and use it for a domain instead of Let's Encrypt.
order: 110
tags: [certificate, tls, https, wildcard]
audience: intermediate
---

Most domains get a free certificate from Let's Encrypt automatically, and you do nothing. Sometimes you need your own: a certificate from your company's private authority, one you bought for a wildcard name, or one that your security team issues. {{app}} stores it encrypted and serves it for the domains you choose.

A TLS certificate is the file that lets a browser trust that a site really is the name it claims to be. It comes with a private key that must stay secret.

## What you need

- The certificate as a PEM file. PEM is a text format that starts with `-----BEGIN CERTIFICATE-----`. If you have intermediate certificates, put the whole chain in the file, with your own (leaf) certificate first.
- The private key as an unencrypted PEM file. It starts with `-----BEGIN PRIVATE KEY-----`, or `BEGIN RSA PRIVATE KEY` or `BEGIN EC PRIVATE KEY`.
- A service with the domain you want to cover. See [Domains and HTTPS](./domains-and-https.md).
- Permission to manage certificates (the `certificate` permissions).

If your key file is protected by a passphrase, remove it first on your own computer:

```bash
openssl pkey -in protected-key.pem -out key.pem
```

## Upload the certificate

1. Click **Settings** in the left menu, then the **Certificates** tab.
2. Click **Upload certificate**.
3. Enter a **Name**, for example `example.com wildcard`.
4. In **Certificate chain**, paste the PEM text, or use the control next to the field to load it from a file. Leaf certificate first, then intermediates.
5. In **Private key**, paste or load the key file. It is sent once and never kept in your browser.
6. Click **Upload certificate** at the bottom of the dialog.

{{app}} checks that the chain is in the right order, that the key matches the certificate, that the key is strong enough (RSA of at least 2048 bits, or EC P-256 or larger), and that the certificate has not expired. It then shows what it read: **Common name**, **Issuer**, **Valid from**, **Valid until**, **Fingerprint (SHA-256)**, **Names** and **Status**.

The chain can be up to 64 KiB and the key up to 16 KiB.

## Use it on a domain

1. Open the service and click the **Domains** tab.
2. Find the domain row, or click **Add domain** and enter the hostname.
3. Keep **HTTPS** on.
4. In the **Certificate** row under the domain, pick your certificate. The picker checks that the certificate covers the hostname.
5. For a wildcard certificate, turn on the **Wildcard** switch for a host such as `*.example.com`, then pick the certificate.
6. Click **Review and save**, **Save revision**, then **Redeploy**.

A domain uses one source of certificates. Picking a custom certificate clears the **DNS provider** field on that domain, and the other way round.

> **Note:** A wildcard like `*.example.com` covers direct subdomains only, such as `shop.example.com`. It does not cover `example.com` itself or `a.b.example.com`. Add the bare name as a second domain if you need it.

## What you should see

- On the **Certificates** page, the new row lists the **Validity** dates and, under **Used by**, the services that use it.
- Opening the domain in a browser shows your certificate when you click the padlock.

## Renew a certificate

Certificates from your own provider do not renew themselves. {{app}} can warn you before they expire. Certificates with 30 days or less left are flagged on the Certificates page, and the system sends a `certificate.expiring` notice at 30, 14, 7, 3, 1 and 0 days. Add a notification rule for it. See [Notifications](../operate/notifications.md).

To renew:

1. Upload the new certificate as a new entry.
2. On each domain that uses the old one, pick the new one in **Certificate**.
3. Save a revision and **Redeploy**.
4. Delete the old certificate once no service uses it.

## Other actions

- **Reveal the private key**: use the **Reveal private key** icon on the row. The reveal is recorded in the audit log with your name and the time, and the key is shown so you can copy it. Anyone with the key can pretend to be your site, so treat it like a password.
- **Delete**: removes the stored chain and key. It is refused while a service still uses the certificate.

## How it is handled

The chain and key are encrypted in the {{app}} database. They travel to the server only inside the signed deploy command. On a Docker server the proxy reads them from a private volume. On Kubernetes they become a TLS Secret that the Ingress uses. A certificate that no domain uses is never sent to a server.

## Common problems

- **"must be an unencrypted PEM private key".** The key has a passphrase. Remove it with the `openssl pkey` command above.
- **The key does not match the certificate.** Check that you paired the right files. Compare their fingerprints with `openssl x509 -noout -modulus -in cert.pem` and `openssl rsa -noout -modulus -in key.pem`.
- **The certificate has expired.** Upload a current one.
- **The picker warns the certificate does not cover the host.** The names in the certificate do not include this hostname. Look at **Names** on the Certificates page.
- **"has a certificate but https is off".** Turn the **HTTPS** switch on for that domain.
