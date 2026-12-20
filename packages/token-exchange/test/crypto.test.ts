import { generateKeyPairSync } from "node:crypto";

import { SignJWT, decodeJwt, importSPKI, jwtVerify } from "jose";
import { describe, expect, it } from "vitest";

import { OIDC_ISSUER, createAppJwtSigner, createOidcVerifier, toPkcs8Pem } from "../src/crypto.js";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const spkiPem = publicKey.export({ type: "spki", format: "pem" }).toString();

describe("toPkcs8Pem", () => {
  it("converts a GitHub-style PKCS#1 key to the same key in PKCS#8", () => {
    const strip = (pem: string) => pem.replace(/\s+/g, "");
    expect(strip(toPkcs8Pem(pkcs1Pem))).toBe(strip(pkcs8Pem));
  });

  it("accepts \\n-escaped single-line secrets", () => {
    const escaped = pkcs1Pem.trim().replace(/\n/g, "\\n");
    expect(toPkcs8Pem(escaped).replace(/\s+/g, "")).toBe(pkcs8Pem.replace(/\s+/g, ""));
  });

  it("passes PKCS#8 through", () => {
    expect(toPkcs8Pem(pkcs8Pem)).toBe(pkcs8Pem.trim());
  });
});

describe("createAppJwtSigner", () => {
  it("signs an RS256 App JWT with the App ID as issuer", async () => {
    const jwt = await createAppJwtSigner("12345", pkcs1Pem)();
    const { payload } = await jwtVerify(jwt, await importSPKI(spkiPem, "RS256"));
    expect(payload.iss).toBe("12345");
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(600);
  });
});

describe("createOidcVerifier", () => {
  const sign = (claims: Record<string, unknown>, audience = "openbot", issuer = OIDC_ISSUER) =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);
  const verify = createOidcVerifier("openbot", async () => publicKey);

  it("returns the repository claim of a valid token", async () => {
    const token = await sign({ repository: "acme/widgets" });
    expect(decodeJwt(token).aud).toBe("openbot");
    await expect(verify(token)).resolves.toEqual({ repository: "acme/widgets" });
  });

  it("rejects the wrong audience", async () => {
    await expect(verify(await sign({ repository: "acme/widgets" }, "sts.amazonaws.com"))).rejects.toThrow();
  });

  it("rejects the wrong issuer", async () => {
    await expect(
      verify(await sign({ repository: "acme/widgets" }, "openbot", "https://evil.example")),
    ).rejects.toThrow();
  });
});
