---

title: People, roles and single sign-on
summary: Invite people, give each one the right role, protect accounts with two-step sign-in, and let your team sign in with an OpenID Connect provider such as Google or Microsoft Entra ID.
order: 90
tags: [users, roles, permissions, sso, oidc, security]
audience: intermediate
---

Everyone who uses {{app}} belongs to an organization. Each person has a role, and the role decides what they may see and change. This guide shows how to invite people, how the roles work, how to protect accounts, and how to set up single sign-on (SSO), which lets people sign in with the company account they already have.

## What you need

- To manage members: the owner or admin role.
- To manage roles: permission to create and edit roles (owners and admins).
- For single sign-on: an account with an identity provider that speaks OpenID Connect, and permission to register an application there.

## Invite a person

{{app}} does not allow open sign-up. Accounts are created during first setup and through invitations.

1. Open **Settings** and choose the **Members** tab.
2. Click **Invite**.
3. Type the person's **Email**, for example `maren@example.com`, and choose their **Role**.
4. Click the button to create the invitation.
5. Copy the **Invite link** from the next screen and send it to the person yourself. **No email is sent.** The link is shown only now. It works once and expires after seven days.

The person opens the link, chooses a name and a password of at least 12 characters, and joins with the role you picked. If they already have an account with that email, they are asked to sign in first and then accept the invitation.

Invitations that have not been used appear under **Pending invitations**. Use the revoke icon there to cancel one.

## Change a role or remove a member

In the **Members** table, the **Role** column has a menu. Pick another role to change it. The trash icon removes the member. People can also leave an organization themselves.

Safety rules:

- The last owner cannot be removed or demoted. An organization always keeps at least one owner.
- Changing the role of an owner asks you to confirm.
- Removed members are not added back by single sign-on.

## Reset a forgotten password

{{app}} sends no email, so a person who lost their password gets a reset link from you.

1. Open **Settings** and choose the **Members** tab.
2. Click the key icon on their row, **Create reset link**, and confirm.
3. Copy the link from the next screen. It is shown only now. Give it to the person in a private message or in person.

The person opens the link, chooses a new password of at least 12 characters and signs in with it. The link works once and expires after 30 minutes. Creating a new link for the same person cancels the old one. Opening the link signs that account out everywhere. Two-factor authentication and passkeys are not touched, so a password reset never turns two-factor off.

Rules that keep this safe:

- You need the permission `reset_password` under **Members**. Owners and admins have it. You can give it to a custom role.
- Only an owner can create a link for an owner. Nobody can create a link for their own account here. Use **Account security**, **Change password** for that.
- You cannot create a link for someone who holds permissions you do not hold.
- You cannot create a link for someone who is also a member of another organization, whatever their role in yours. You cannot judge what they hold there, and the link opens the whole account. The person who runs the control server can print one.
- A person who only signs in through single sign-on has no password, so there is nothing to reset.
- Anyone with the link can set the password until it is used or expires, so share it privately. Each link made, used or refused is in the audit log without the link itself.

If you are the only owner, or you are locked out, the person who runs the control server can print a link, which also works for owners:

```bash
docker compose exec control-plane wcws reset-password --email maren@example.com
```

If someone lost their authenticator phone and their recovery codes, the same person can turn two-factor off for that account. It needs `--yes` as a confirmation:

```bash
docker compose exec control-plane wcws reset-2fa --email maren@example.com --yes
```

## The roles, in plain words

There are four built-in roles, plus any custom roles you create.

| Role      | What it is for       | What it can do                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------- | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Owner     | The people in charge | Everything, including deleting the organization, opening a terminal inside a service, backing up {{app}} itself and installing updates                                                                                                                                                                                                                                                                                         |
| Admin     | Trusted operators    | Everything except deleting the organization, opening terminals, backing up {{app}} itself and installing updates                                                                                                                                                                                                                                                                                                               |
| Developer | People who ship apps | Build and deploy services, manage secrets, domains, backups and uptime checks, and rename, retime or pause schedules (creating or running one, and changing its command, needs the terminal permission). Cannot manage members, roles, servers, registries, Git providers, notifications or SSO. Can open the Secrets list, but cannot use the audited "reveal" action for certificate keys, webhook secrets or the backup key |
| Viewer    | Read-only access     | See projects, services, servers and settings, but not secrets, the audit log, logs, SSO settings or platform information                                                                                                                                                                                                                                                                                                       |

A few permissions are kept apart on purpose:

- **Terminal access** into a running service belongs to owners by default. So do the schedule actions that run a command in a service: creating a schedule, changing its command and running it by hand need the terminal permission as well as the schedule permissions, and the output of a run is shown only to people who hold it. Other roles can still rename, retime and pause a schedule and see each run's status and exit code. A schedule created before this change keeps running as it was; review the existing ones.
- **Platform backup and updates** (see [Back up {{app}} itself](platform-backups.md) and [Updates and releases](updates-and-releases.md)) belong to owners only.
- **Revealing** a secret value, a certificate key or the backup private key needs a reveal permission. Showing a Git webhook secret needs the permission to update Git providers. Each reveal is recorded in the audit log.
- **Publishing** a public status page is separate from editing one.
- **Importing a database** from another server needs `database:import` under **Databases**, together with permission to update the target service. Owners and admins have it by default.

> **Note:** The reveal permission is not a wall against someone who can deploy. A person who can deploy a service could make it print its own environment. Give deploy rights only to people you trust with those secrets.

### Create a custom role

1. In **Settings**, open the **Roles** tab.
2. Click **New role**.
3. Type a **Name** (2 to 40 characters) and a **Description**.
4. Under **Permissions**, tick what the role may do. Permissions are grouped by area, such as projects, services, domains, secrets, servers, backups and notifications. Most areas have read, create, update and delete, and some have extra actions such as deploy or run.
5. Save.

Then assign the role to a member. To delete a custom role, first move every member who has it to another role. The built-in roles cannot be changed.

## Protect accounts

Every person manages their own sign-in under **Settings**, **Account security**.

- **Password**: at least 12 characters. Use **Change password** to change it. If you lost it, an owner or admin can create a reset link for you, see [Reset a forgotten password](#reset-a-forgotten-password).
- **Two-factor authentication**: sign-in asks for a six digit code from an authenticator app (any TOTP app). Set it up with a QR code, and save the recovery codes it gives you. Each recovery code works once. Five wrong codes in a row lock the account for 15 minutes.
- **Passkeys**: use your fingerprint, face or a security key instead of a password. Click **Add passkey** and name it, for example `MacBook Touch ID`. Your browser must support passkeys.
- **Sessions**: shows where you are signed in. You can end one, or **End all other sessions**. A session lasts seven days.
- **Linked accounts**: identity providers you can sign in with.

> **Tip:** Turn on two-factor authentication for every owner and admin first. A stolen owner password is the worst day you can have.

## Single sign-on with OpenID Connect

OpenID Connect (OIDC) is a standard way for one service to trust another service's login. With it, people click **Continue with** and the name of your provider on the sign-in page, then sign in at your identity provider, for example Google Workspace, Microsoft Entra ID, Keycloak, Authentik or Okta. {{app}} never sees their password.

### Before you start

1. At your identity provider, create an application of type "web" (confidential client with a secret).
2. Register this redirect URI at the provider: it is shown at the top of **Settings**, **Single sign-on**, and looks like `https://control.example.com/api/auth/sso/callback`. Use the copy button. The flow is the authorization code flow with PKCE.
3. Write down the **issuer URL**, the **client ID** and the **client secret**.

### Add the provider

1. Open **Settings**, then **Single sign-on**.
2. Click **Add provider**.
3. Fill in the form:
   - **Name**: shown on the sign-in button, for example `Example Co SSO`.
   - **Issuer URL**: the address that serves `/.well-known/openid-configuration`.
   - Click **Test discovery** to check that {{app}} can read the provider's settings and keys.
   - **Client ID** and **Client secret**. The secret is encrypted and never shown again.
   - **Allowed email domains**: one per line, for example `example.com`. Only people whose verified email ends with one of these can sign in.
   - **Default role**: given to new people when no group matches. The owner role is never available here.
   - **Scopes**: the default is `openid email profile`. The `openid` scope is always requested.
   - **Group to role mapping** (optional): the **Groups claim** name (default `groups`) and rows that map a group to a role. The first row whose group the person has decides their role at every sign-in.
   - **Enabled**: a disabled provider has no button on the sign-in page.
4. Click **Add provider**. {{app}} checks the provider before saving.

New people are created on their first sign-in, with the role you chose. The page lists each provider with its default role, domains, mapping count, how many people signed in through it, and the result of its last test. A section called **Recent sign-ins and failures** shows what happened lately.

### Example: Google

At Google Cloud Console, create an OAuth client of type **Web application**.

- **Authorized redirect URI**: paste the URI from {{app}}.
- **Issuer URL** in {{app}}: `https://accounts.google.com`.
- **Client ID** and **Client secret**: copy them from the OAuth client.
- **Allowed email domains**: your Google Workspace domain, for example `example.com`.
- Google does not send a groups claim. Skip the group mapping and use the **Default role**.

### Example: Microsoft Entra ID

At the Entra admin center, go to App registrations and register a new application with the platform type **Web**.

- **Redirect URI**: paste the URI from {{app}}.
- **Issuer URL** in {{app}}: `https://login.microsoftonline.com/<your-tenant-id>/v2.0`, with your own tenant id.
- **Client ID**: the Application (client) ID.
- **Client secret**: create one under Certificates and secrets and copy its **Value** right away. It is not shown again.
- For group mapping, add a groups claim under Token configuration. Entra sends group object ids (long identifiers), so the group names in the mapping rows must be those ids.
- Entra may not include the email address or an email-verified flag in the ID token by default. If sign-in fails with "The identity provider has not verified your email address", see the note below.

> **Warning:** {{app}} only accepts a sign-in when the ID token says `email_verified` is exactly `true`, and it carries an email claim. A provider that leaves this out will be refused, even for the right person. Single sign-on was tested here against a local test provider, not against a real Google, Entra, Keycloak or Authentik. Try it with a second account, while you are still signed in as owner, before you rely on it.

### Require single sign-on

Once at least one provider is enabled, you can switch on **Require single sign-on**. Then everyone except owners must use a provider. Their passwords and passkeys stop working for this organization.

- Owners keep password and passkey access. This is the break-glass way in if the provider is down or misconfigured. Keep at least one owner whose password works.
- Existing sessions stay valid until they end.
- You cannot remove the last enabled provider while it is required.
- Single sign-on replaces local two-factor. The identity provider is responsible for multi-factor.

### How accounts are matched

- An account that single sign-on created for one organization can only join that organization. It does not see or accept invitations from other organizations, because its email address was vouched for by that one organization's identity provider and nobody else's. To join another organization, that person needs an invitation for a different email address.
- A provider can only hand out roles that the person who saved it could assign themselves, and never owner. The roles are checked again at every sign-in: when the person who set them up leaves the organization or no longer holds those permissions, new people are refused until someone who does hold them saves the provider again.
- The sign-in page lists only your own organization's providers until a person types an email address. Then it also shows providers that accept that email's domain, so other organizations' provider names are not listed to strangers.
- A provider identity is never joined to an existing account only because the email matches. If someone already has an account, they see the message "An account with your email address already exists", sign in with their password, and link the provider under **Account security**, **Linked accounts**.
- Providers on a private network are refused unless an owner or admin turns on **Allow private single sign-on providers** in **Settings**, **Policy**.
- {{app}} remembers the provider's token endpoint host. If it moves, sign-ins are refused until an admin reviews the provider. Change the issuer or client ID and you must type the client secret again.

## What you should see

- The invited person appears in **Members** with their role.
- On the sign-in page, a **Continue with** button for each enabled provider.
- After a first SSO sign-in, the person is in **Members** with the default role, and the audit log has an entry "Account created on first single sign-on".

## Common problems

- **The invite link does not work.** It expires after seven days, works once, and is shown only when created. Revoke it and invite again.
- **"Your email address is not on the list of domains allowed for this sign-in."** Add the person's domain under **Allowed email domains**.
- **"The identity provider has not verified your email address."** The ID token lacks `email_verified: true`. See the warning above.
- **"Your account is no longer a member of this organization."** The person was removed. Invite them again.
- **"The sign-in is set up with a role that does not exist anymore."** A custom role was deleted. Edit the provider and pick another role.
- **Locked out after requiring SSO.** Sign in as an owner with a password or passkey and switch the requirement off.
- **You cannot see the Single sign-on tab.** Only owners and admins can read SSO settings by default.
