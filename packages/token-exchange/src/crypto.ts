/**
 * Key handling and JWTs for the token exchange.
 *
 * GitHub hands out App private keys as PKCS#1 PEM (`BEGIN RSA PRIVATE KEY`),
 * but WebCrypto (Workers, Node) only imports PKCS#8. `toPkcs8Pem` wraps a
 * PKCS#1 key in the PKCS#8 envelope so the downloaded `.pem` can be stored
 * as-is; PKCS#8 input passes through unchanged.
 */
import { SignJWT, createRemoteJWKSet, importPKCS8, jwtVerify } from "jose";
import type { JWTVerifyGetKey } from "jose";

import type { OidcClaims } from "./handler.js";

export const OIDC_ISSUER = "https://token.actions.githubusercontent.com";
export const DEFAULT_AUDIENCE = "openbot";

function derLength(n: number): Uint8Array {
  if (n < 0x80) return Uint8Array.of(n);
  const bytes: number[] = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
}

function der(tag: number, content: Uint8Array): Uint8Array {
  const len = derLength(content.length);
  const out = new Uint8Array(1 + len.length + content.length);
  out[0] = tag;
  out.set(len, 1);
  out.set(content, 1 + len.length);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** Normalize a PEM private key (PKCS#1 or PKCS#8, `\n`-escaped or not) to PKCS#8 PEM. */
export function toPkcs8Pem(pem: string): string {
  const text = pem.replace(/\\n/g, "\n").trim();
  const pkcs1 = /-----BEGIN RSA PRIVATE KEY-----([\s\S]+?)-----END RSA PRIVATE KEY-----/.exec(text);
  if (pkcs1 === null) return text;

  const rsaKey = base64ToBytes(pkcs1[1]!.replace(/\s+/g, ""));
  // PrivateKeyInfo ::= SEQUENCE { version 0, AlgorithmIdentifier rsaEncryption, OCTET STRING key }
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const rsaAlgorithm = Uint8Array.of(
    0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
  );
  const info = der(0x30, concat(version, rsaAlgorithm, der(0x04, rsaKey)));
  const lines = bytesToBase64(info).match(/.{1,64}/g) ?? [];
  return ["-----BEGIN PRIVATE KEY-----", ...lines, "-----END PRIVATE KEY-----"].join("\n");
}

/** Build a function that mints a GitHub App JWT (backdated 60s, valid 9 min). */
export function createAppJwtSigner(appId: string, privateKeyPem: string): () => Promise<string> {
  let key: Promise<CryptoKey> | undefined;
  return async () => {
    key ??= importPKCS8(toPkcs8Pem(privateKeyPem), "RS256");
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setIssuer(appId)
      .setIssuedAt(now - 60)
      .setExpirationTime(now + 9 * 60)
      .sign(await key);
  };
}

const githubJwks = createRemoteJWKSet(new URL(`${OIDC_ISSUER}/.well-known/jwks`));

/** Build an OIDC verifier for GitHub Actions tokens with the given audience. */
export function createOidcVerifier(
  audience: string,
  keys: JWTVerifyGetKey = githubJwks,
): (token: string) => Promise<OidcClaims> {
  return async (token) => {
    const { payload } = await jwtVerify(token, keys, {
      issuer: OIDC_ISSUER,
      audience,
      algorithms: ["RS256"],
    });
    if (typeof payload.repository !== "string") {
      throw new Error("OIDC token has no repository claim");
    }
    return { repository: payload.repository };
  };
}
