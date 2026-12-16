import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { AddressInfo } from "node:net";
import test from "node:test";
import { runInNewContext } from "node:vm";
import express from "express";
import helmet from "helmet";
import authRouter from "./auth";
import { env } from "../config/env";
import * as database from "../db";
import * as emailService from "../services/email";
import { hashPassword } from "../services/passwords";

type JsonBody = Record<string, unknown>;

async function authRequest(path: string, init?: RequestInit): Promise<Response> {
  const app = express();
  app.use(helmet());
  app.use(express.json());
  app.use("/api/auth", authRouter);
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve, reject) => {
    server.once("listening", resolve);
    server.once("error", reject);
  });
  try {
    const address = server.address() as AddressInfo;
    return await fetch(`http://127.0.0.1:${address.port}/api/auth${path}`, init);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

function postAuth(path: string, body: JsonBody): Promise<Response> {
  return authRequest(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function postLogin(body: JsonBody): Promise<{ status: number; body: JsonBody }> {
  const response = await postAuth("/login", body);
  return { status: response.status, body: await response.json() as JsonBody };
}

function mockUser(passwordHash: string, verified = true) {
  return {
    id: "usr_test", first_name: "Test", last_name: "User", email: "test@example.com",
    phone_e164: null, business_name: null, role: "admin", verified,
    phone_verified_at: null, password_hash: passwordHash,
  };
}

test("login rejects malformed requests before reaching the database", async () => {
  const result = await postLogin({ password: "example-password" });
  assert.equal(result.status, 400);
  assert.equal(result.body.ok, false);
});

test("login returns 401 for an unknown account and wrong password", async () => {
  const db = database as { query: typeof database.query };
  const original = db.query;
  try {
    db.query = (async () => ({ rows: [] })) as unknown as typeof database.query;
    const unknown = await postLogin({ identifier: "test@example.com", password: "wrong-password" });
    assert.equal(unknown.status, 401);
    assert.equal(unknown.body.message, "Invalid login credentials");

    const passwordHash = await hashPassword("correct-password");
    db.query = (async () => ({ rows: [mockUser(passwordHash)] })) as unknown as typeof database.query;
    const wrongPassword = await postLogin({ identifier: "test@example.com", password: "wrong-password" });
    assert.equal(wrongPassword.status, 401);
    assert.equal(wrongPassword.body.message, "Invalid login credentials");
  } finally {
    db.query = original;
  }
});

test("login requests email verification for an unverified account", async () => {
  const db = database as { query: typeof database.query };
  const original = db.query;
  try {
    const passwordHash = await hashPassword("correct-password");
    db.query = (async () => ({ rows: [mockUser(passwordHash, false)] })) as unknown as typeof database.query;
    const result = await postLogin({ identifier: "test@example.com", password: "correct-password" });
    assert.equal(result.status, 403);
    assert.equal(result.body.code, "EMAIL_VERIFICATION_REQUIRED");
  } finally {
    db.query = original;
  }
});

test("successful login issues both token types and a complete session", async () => {
  const db = database as { query: typeof database.query; pool: typeof database.pool };
  const originalQuery = db.query;
  const originalConnect = db.pool.connect;
  const passwordHash = await hashPassword("correct-password");
  let sessionInserted = false;
  const client = {
    query: async (sql: string) => {
      if (sql.includes("SELECT token_version")) return { rows: [{ token_version: 0 }] };
      if (sql.includes("INSERT INTO auth_sessions")) sessionInserted = true;
      return { rows: [] };
    },
    release: () => undefined,
  };
  try {
    db.query = (async () => ({ rows: [mockUser(passwordHash)] })) as unknown as typeof database.query;
    db.pool.connect = (async () => client) as typeof database.pool.connect;
    const result = await postLogin({ identifier: "test@example.com", password: "correct-password" });
    assert.equal(result.status, 200);
    assert.equal(result.body.userId, "usr_test");
    assert.match(String(result.body.accessToken), /^v2\./);
    assert.match(String(result.body.refreshToken), /^r1\./);
    assert.equal(sessionInserted, true);
  } finally {
    db.query = originalQuery;
    db.pool.connect = originalConnect;
  }
});

test("email password recovery sends a clickable HTTPS link and a pasteable token", async (t) => {
  const address = "buyer+reset@gmail.com";
  const db = database as { query: typeof database.query };
  const mail = emailService as { sendTransactionalEmail: typeof emailService.sendTransactionalEmail };
  const config = env as { PUBLIC_API_URL?: string };
  const previousApiUrl = config.PUBLIC_API_URL;
  let sentEmail: Parameters<typeof mail.sendTransactionalEmail>[0] | undefined;
  let savedHash: unknown;
  t.mock.method(db, "query", async (sql: string, parameters: unknown[]) => {
    if (sql.includes("INSERT INTO password_reset_tokens")) {
      savedHash = parameters[1];
      return { rows: [] };
    }
    assert.match(sql, /SELECT id, email, role FROM users/);
    return { rows: [{ id: "usr_test", email: address, role: "admin" }] };
  });
  t.mock.method(mail, "sendTransactionalEmail", async (message: NonNullable<typeof sentEmail>) => {
    sentEmail = message;
  });
  config.PUBLIC_API_URL = "https://backend.example.test/api/";
  try {
    const response = await postAuth("/forgot-password", { identifier: address });
    assert.equal(response.status, 200);
  } finally {
    config.PUBLIC_API_URL = previousApiUrl;
  }

  assert.ok(sentEmail);
  assert.doesNotMatch(sentEmail.text, /gmail\.com|sparepartshubmobileclean:\/\//);
  const linkText = sentEmail.text.match(/^https:\/\/\S+$/m)?.[0];
  assert.ok(linkText);
  const landingUrl = new URL(linkText);
  assert.equal(landingUrl.origin, "https://backend.example.test");
  assert.equal(landingUrl.pathname, "/api/auth/reset-password");
  assert.equal(landingUrl.search, "");
  assert.ok(sentEmail.html?.includes(`href="${linkText.replace(/&/g, "&amp;")}"`));

  const token = sentEmail.text.match(/^Reset token: ([0-9a-f]{64})$/m)?.[1];
  assert.ok(token);
  assert.equal(savedHash, createHash("sha256").update(token).digest("hex"));

  const page = await authRequest("/reset-password");
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  const html = await page.text();
  assert.ok(!html.includes(token));
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  const scriptHash = createHash("sha256").update(script).digest("base64");
  assert.ok(page.headers.get("content-security-policy")?.includes(`'sha256-${scriptHash}'`));

  const appLink = { href: "", hidden: true, dataset: { scheme: env.APP_DEEP_LINK_SCHEME } };
  const pageContext = {
    URLSearchParams,
    document: { getElementById: () => appLink },
  };
  runInNewContext(script, { ...pageContext, window: { location: { hash: "" } } });
  assert.equal(appLink.hidden, true);
  runInNewContext(script, { ...pageContext, window: { location: { hash: landingUrl.hash } } });
  assert.equal(appLink.hidden, false);
  const deepLink = new URL(appLink.href);
  assert.equal(deepLink.protocol, `${env.APP_DEEP_LINK_SCHEME}:`);
  assert.equal(deepLink.hostname, "reset-password");
  assert.equal(deepLink.searchParams.get("email"), address);
  assert.equal(deepLink.searchParams.get("token"), token);
});
