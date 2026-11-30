import { canonicalize } from "./canonicalize";
import { concatBuffers, hexToBuffer, base64ToBuffer } from "./buffers";
import { authHeaders } from "../auth/authFetch";
import { CONFIDENTIALITY_CHAIN_URL } from "../config/apiConfig";

export const fetchPublicKey = async (userId, algorithm = "ECDSA-P256") => {
  const res = await fetch(`${CONFIDENTIALITY_CHAIN_URL}/api/file-sharing/keys/${userId}/${algorithm}`, { headers: authHeaders() });
  if (!res.ok) return null;
  const { publicKey } = await res.json();
  return publicKey;
}

// Every key this user has registered for the algorithm (newest first), as
// { publicKey, revokedAt } with revokedAt null for a key still in use. The
// backend keeps key history additively, so verification can accept a signature
// made with a since-rotated key — see verifySignatureAsOf. Returns [] if the
// user has no registered keys (or the lookup fails).
export const fetchKeyHistory = async (userId, algorithm = "ECDSA-P256") => {
  const res = await fetch(`${CONFIDENTIALITY_CHAIN_URL}/api/file-sharing/keys/${userId}/${algorithm}/all`, { headers: authHeaders() });
  if (!res.ok) return [];
  const rows = await res.json();
  return Array.isArray(rows)
    ? rows.filter((r) => r?.publicKey).map((r) => ({ publicKey: r.publicKey, revokedAt: r.revokedAt ?? null }))
    : [];
}

// The server sends times with microseconds; parse only to milliseconds, the
// precision every browser accepts. NaN if missing or unreadable.
const parseServerTime = (value) =>
  typeof value === "string" ? Date.parse(value.replace(/(\.\d{3})\d+/, "$1")) : NaN;

export const importPublicKey = async (publicKeyBase64) => {
  const spki = base64ToBuffer(publicKeyBase64);
  return crypto.subtle.importKey(
    "spki",
    spki,
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["verify"]
  );
}

export const verifyBlock = async (signature, fileHash, metadataBlock, publicKey) => {
  if (!publicKey) {
    return { valid: false, reason: "key-not-found" };
  }

  const payload = concatBuffers(
    hexToBuffer(fileHash),
    hexToBuffer(metadataBlock.previousHash ?? ""),
    new TextEncoder().encode(canonicalize(metadataBlock))
  );

  const isValid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    publicKey,
    base64ToBuffer(signature),
    payload
  );

  return isValid
    ? { valid: true }
    : { valid: false, reason: "invalid-signature" };
}

// Verifies against a user's full key history: passes if ANY of their registered
// keys verifies the signature. This is what makes key rotation non-destructive —
// a file signed with an old key still verifies after the user's current key has
// changed. Same result shape as verifyBlock. 'key-not-found' when the user has
// no registered keys at all; 'invalid-signature' when they have keys but none
// match.
export const verifyBlockWithHistory = async (signature, fileHash, metadataBlock, publicKeysBase64) => {
  if (!publicKeysBase64 || publicKeysBase64.length === 0) {
    return { valid: false, reason: "key-not-found" };
  }

  for (const base64 of publicKeysBase64) {
    const publicKey = await importPublicKey(base64);
    const result = await verifyBlock(signature, fileHash, metadataBlock, publicKey);
    if (result.valid) {
      return { valid: true };
    }
  }

  return { valid: false, reason: "invalid-signature" };
}

// Verifies a share's signature against the keys its sender still had in use
// when the server recorded the share (recordedAt, the server's own time, which
// a client cannot backdate): a key counts only if it was never revoked or was
// revoked after that. So files shared before a lost device's keys were revoked
// still verify, and anything signed with those keys afterwards does not —
// reported as 'key-revoked'. Otherwise the same results as
// verifyBlockWithHistory.
export const verifySignatureAsOf = async (signature, fileHash, metadataBlock, keyHistory, recordedAt) => {
  const recorded = parseServerTime(recordedAt);
  const inUseAt = (key) => key.revokedAt == null || recorded < parseServerTime(key.revokedAt);
  const usable = keyHistory.filter(inUseAt).map((key) => key.publicKey);
  const revoked = keyHistory.filter((key) => !inUseAt(key)).map((key) => key.publicKey);

  const result = await verifyBlockWithHistory(signature, fileHash, metadataBlock, usable);
  if (!result.valid && revoked.length > 0
      && (await verifyBlockWithHistory(signature, fileHash, metadataBlock, revoked)).valid) {
    return { valid: false, reason: "key-revoked" };
  }
  return result;
}
