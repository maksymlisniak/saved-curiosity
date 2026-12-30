import { describe, expect, it } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { app } from "./index";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const clerkEnv = {
  CLERK_SECRET_KEY: "sk_test_dummy",
  CLERK_PUBLISHABLE_KEY: `pk_test_${Buffer.from("clerk.example.com$").toString("base64")}`,
  CLERK_JWT_KEY: publicKey.export({ type: "spki", format: "pem" }).toString(),
};

function sessionToken(claims: object = {}) {
  const encode = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const payload = `${encode({ alg: "RS256", typ: "JWT", kid: "test", cat: "cl_B7d4PD111AAA" })}.${encode({ sub: "user_test", sid: "sess_test", iss: "https://clerk.example.com", iat: now, nbf: now - 1, exp: now + 60, ...claims })}`;
  return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url")}`;
}

// The invalid ID answers 400 only after authentication has passed.
const requestLinks = (token: string, env: object) =>
  app.request(
    "/api/links/not-a-number",
    { method: "DELETE", headers: { Authorization: `Bearer ${token}` } },
    env,
  );

describe("links authentication", () => {
  it("rejects unauthenticated requests on every links endpoint", async () => {
    for (const [path, method] of [
      ["/api/links", "GET"],
      ["/api/links/export", "GET"],
      ["/api/links", "POST"],
      ["/api/links/1", "DELETE"],
    ]) {
      const response = await app.request(path, { method }, {});
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
  });
  it("fails closed when Clerk keys are not configured", async () => {
    const response = await app.request(
      "/api/links",
      { headers: { Authorization: "Bearer invalid" } },
      {},
    );
    expect(response.status).toBe(503);
  });
  it("keeps the health endpoint public", async () => {
    expect((await app.request("/api/health", {}, {})).status).toBe(200);
  });
  it("verifies session signatures before reaching the links route", async () => {
    const token = sessionToken();
    expect((await requestLinks(token, clerkEnv)).status).toBe(400);
    expect(
      (await requestLinks(`${token.slice(0, -8)}invalid`, clerkEnv)).status,
    ).toBe(401);
  });
  it("accepts only sessions from the configured site origin", async () => {
    const env = {
      ...clerkEnv,
      CLERK_AUTHORIZED_ORIGIN: "https://site.example.com",
    };
    const status = async (claims?: object) =>
      (await requestLinks(sessionToken(claims), env)).status;
    expect(await status({ azp: "https://site.example.com" })).toBe(400);
    expect(await status({ azp: "https://other.example.com" })).toBe(401);
    expect(await status()).toBe(401);
  });
});
