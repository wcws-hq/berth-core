---

title: Brand the console with your own name and logo
summary: Change the product name, logo, favicon, accent colour and sign-in page wording so the console looks like your own.
order: 120
tags: [branding, logo, sign-in, white label]
audience: beginner
---

Branding changes how the console looks to the people who use it. You can give it your own name and logo, pick an accent colour, and write your own words on the sign-in page. It does not change how anything works.

## What you need

- The owner or admin role, in the **first organization** of this installation. Branding applies to the whole installation, and only the organization that setup created can change it. Other organizations can look at the page but not edit it, and the page tells them so.
- A logo and a favicon (optional): PNG, JPEG, WebP or SVG files, each at most 256 KiB. A square logo works best.
- An accent colour as a hex code, for example `#3ddc97` (optional).

## Change the branding

1. Open **Settings** and choose the **Branding** tab.
2. Fill in the sections. A preview of the sign-in page on the right shows your changes as you type.
3. Click **Save branding**.

### Identity

- **Product name**: 1 to 40 characters, no angle brackets. It replaces the name in the console and on the sign-in page.
- **Logo**: shown next to the name.
- **Favicon**: the small icon in the browser tab.

Use the remove button next to an image to go back to the built-in one.

### Accent colour

The accent colour is used for buttons, focus rings and highlights. Type a hex code, or use the colour picker. Leave it empty to keep the built-in mint colour.

The console is dark, so the colour has to stay readable on black. A colour that is too dark is refused with a message about contrast.

### Sign-in page

- **Headline**: the large text. It defaults to "Sign in".
- **Subtitle**: the line below. It defaults to "Use your account to continue."
- **Footer links**: up to five links, each with a label and an address. Addresses must use https. Use **Add link**, for example a link labelled `Status` pointing to `https://status.example.com`.
- **Hide "Powered by"**: turns off the "Powered by" line at the bottom of the sign-in page.

## Pictures are cleaned for safety

An uploaded picture is checked by its content, not only its file name. SVG files are rewritten to a safe subset: scripts, event handlers, embedded objects, external references and styles are removed or refused. Pictures are served so that a browser will not run them as code. If an SVG is refused, export it again from your design tool as a plain shape without scripts, or use PNG.

## What you should see

- The preview updates while you edit.
- After saving, a "Branding saved" message. Open the sign-in page in a private window to see the result.
- Your product name in the sidebar and on the browser tab.

## Common problems

- **You can see the page but cannot edit it.** Branding belongs to the first organization. Ask an owner of that organization.
- **The logo is refused.** Check the type (PNG, JPEG, WebP or SVG) and the size (256 KiB or less).
- **The accent colour is refused.** It is too dark to read on the black background. Choose a lighter one.
- **A footer link is refused.** Only https addresses are accepted, and there can be five links at most.
- **The old logo still shows.** Reload the page. Browsers keep favicons for a long time, so close the tab and open it again.
