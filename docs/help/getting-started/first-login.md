---

title: Sign in for the first time
summary: Open the setup link, create the owner account and your organization, and lock your account down with a second step.
order: 60
tags: [setup, login, owner, security]
audience: beginner
---

After the install, you open the setup link once. It creates the very first account, called the **owner**, and your **organization** (the team space that everything lives in). This takes about two minutes.

## What you need

- The setup link the installer printed, for example `https://control.example.com/setup#token=...`. If you lost it, see [Install on a server](install-on-a-server.md).
- A password manager or another safe place to store your password.

## Steps

1. Paste the whole setup link into your browser's address bar and press Enter. Include everything after the `#`.

2. You see the page **Create the owner account**. It has two steps, shown at the top as **1. Owner** and **2. Organization**. Fill in:
   - **Full name**: your name, for example `Amira Halloran`.
   - **Email**: the address you will sign in with, for example `amira@example.com`.
   - **Password**: at least 12 characters. A strength meter under the box shows how strong it is. A few random words joined together make a good password.
   - **Confirm password**: type it again.

3. Click **Continue**.

4. You see **Name your organization**. Type the **Organization name**, for example `Halloran Supply`. Under the box, {{app}} shows the **Slug**, a short lowercase version of the name (for example `halloran-supply`).

   > **Warning:** The slug becomes part of every container and namespace name and cannot be changed later. Read it before you continue.

5. Check that **Owner** shows your email, then click **Create and sign in**.

6. You are signed in and land on the **Overview** page.

## Why the owner matters

The owner has every permission and cannot be locked out by other members. Setup closes permanently when this step finishes. Nobody can use the setup link again, even with the right token.

If someone opens the setup page later, they see **Setup is already complete** and a **Go to sign in** button.

## Protect the owner account right away

The owner account can do everything, so give it a second lock.

1. Click the round badge with your initials in the top right, then choose **Profile and security**. (You can also open **Settings** and click the **Account security** tab.)
2. Add one of these:
   - A **passkey**: your fingerprint, face or a security key, in place of typing a password. Under **Passkeys**, type a name such as `MacBook Touch ID` and click **Add passkey**.
   - **Two-factor authentication** with an authenticator app (an app on your phone that shows a six digit code that changes every 30 seconds). Click **Set up authenticator app**, scan the QR code and enter the **Verification code**. Save the recovery codes it shows in a safe place.

## Signing in later

1. Open `https://control.example.com`.
2. Type your **Email** and **Password**, then click **Sign in**.
3. Or click **Sign in with a passkey** if you added one.

## What you should see

- The Overview page with a left menu and a top bar.
- Your initials in the top right and your organization name in the organization switcher.
- No servers yet. The next guides add one.

## Common problems

- **"Setup link needed".** The `#token=...` part was cut off. Print the link again with `cd /opt/wcws-control && docker compose exec control-plane wcws setup-token` on the server.
- **"That setup token was not accepted".** The token is wrong or was replaced. Print a fresh link the same way.
- **"Too many attempts. Wait a minute and try again."** Wait one minute and click again.
- **The password is rejected.** Use at least 12 characters. The strength meter tells you what to add.
- **I forgot my password.** Ask another owner or admin for help. If you were the only one, see [Troubleshooting](../operate/troubleshooting.md).

## What to read next

[A tour of the app](tour-of-the-app.md), then [Connect your first server](connect-your-first-server.md).
