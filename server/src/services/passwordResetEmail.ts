import { createHash } from "node:crypto";
import { env } from "../config/env";

export const passwordResetPagePath = "/reset-password";

export function passwordResetEmail(email: string, token: string) {
  let resetLink: URL | undefined;
  if (env.PUBLIC_API_URL) {
    const apiUrl = new URL(env.PUBLIC_API_URL);
    if (apiUrl.protocol === "https:") {
      const apiPath = apiUrl.pathname.replace(/\/+$/, "") || "/api";
      resetLink = new URL(apiUrl.origin);
      resetLink.pathname = `${apiPath}/auth${passwordResetPagePath}`;
      // Keep the credentials in the fragment and the email domain out of plain-text autolinks.
      resetLink.hash = new URLSearchParams({ email, token }).toString().replace(/\./g, "%2E");
    }
  }

  const expires = "This one-time token expires in 15 minutes.";
  const instructions = resetLink
    ? "If the link does not open QuickServe, copy the token below into the Reset Password screen."
    : "Enter the reset token in the QuickServe app on the Reset Password screen.";
  const textLink = resetLink ? `Open this link to reset your QuickServe password:\n${resetLink.href}\n\n` : "";
  const htmlLink = resetLink ? `<p><a href="${resetLink.href.replace(/&/g, "&amp;")}">Reset your QuickServe password</a></p>` : "";
  return {
    to: email,
    subject: "Reset your QuickServe password",
    text: `${textLink}${instructions}\n\nReset token: ${token}\n\n${expires}`,
    html: `${htmlLink}<p>${instructions}</p><p>Reset token: <code>${token}</code></p><p>${expires}</p>`,
    template: "password-reset",
  };
}

const openAppScript = `
const params = new URLSearchParams(window.location.hash.slice(1));
const email = params.get("email");
const token = params.get("token");
const link = document.getElementById("open-quickserve");
if (email && email.includes("@") && email.length <= 254 && /^[0-9a-f]{64}$/.test(token || "")) {
  link.href = link.dataset.scheme + "://reset-password?" + new URLSearchParams({ email, token });
  link.hidden = false;
}
`;

const scriptHash = createHash("sha256").update(openAppScript).digest("base64");

export const passwordResetPageHeaders = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": `default-src 'none'; script-src 'sha256-${scriptHash}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
};

export const passwordResetPage = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Reset your QuickServe password</title>
</head>
<body>
  <main>
    <h1>Reset your QuickServe password</h1>
    <p><a id="open-quickserve" data-scheme="${env.APP_DEEP_LINK_SCHEME}" hidden>Open QuickServe</a></p>
    <p>If QuickServe doesn't open, copy the reset token from your email and paste it into the app's Reset Password screen.</p>
  </main>
  <script>${openAppScript}</script>
</body>
</html>`;
