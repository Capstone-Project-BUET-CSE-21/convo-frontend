import { bufferToBase64 } from "./buffers";
import { authHeaders } from "../auth/authFetch";
import { CONFIDENTIALITY_CHAIN_URL } from "../config/apiConfig";

const DB_NAME = "convo-keys";
const STORE_NAME = "keypairs";

const openDb = () => {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Composite key so ECDSA and ECDH private keys don't collide for the same user
const storageKey = (userId, algorithm) => `${userId}:${algorithm}`;

const KEY_PARAMS = {
  "ECDSA-P256": { params: { name: "ECDSA", namedCurve: "P-256" }, usages: ["sign", "verify"], publicUsages: ["verify"] },
  "ECDH-P256": { params: { name: "ECDH", namedCurve: "P-256" }, usages: ["deriveKey", "deriveBits"], publicUsages: [] },
};

// Each (user, algorithm) entry holds { privateKey, publicKey }. The private key
// is non-extractable: it can sign or derive keys, but no script, this app's
// included, can read it out of the browser. Public keys are always exportable,
// so keeping the public half alongside is what makes that possible.
const putKeyRecord = async (userId, algorithm, record) => {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).put(record, storageKey(userId, algorithm));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

const deleteKeyRecord = async (userId, algorithm) => {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readwrite");
    tx.objectStore(STORE_NAME).delete(storageKey(userId, algorithm));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// Keys stored before private keys were made non-extractable are a bare,
// extractable private key. Re-import it as non-extractable, with its public
// half, and store that instead: the same key pair, so nothing needs to be
// registered again and files signed with it still verify.
const upgradeLegacyKey = async (userId, algorithm, legacyPrivateKey) => {
  const { params, publicUsages } = KEY_PARAMS[algorithm];
  const jwk = await crypto.subtle.exportKey("jwk", legacyPrivateKey);
  const record = {
    privateKey: await crypto.subtle.importKey("jwk", jwk, params, false, legacyPrivateKey.usages),
    publicKey: await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y },
      params,
      true,
      publicUsages
    ),
  };
  await putKeyRecord(userId, algorithm, record);
  return record;
}

const getKeyRecord = async (userId, algorithm) => {
  const db = await openDb();
  const stored = await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, "readonly");
    const req = tx.objectStore(STORE_NAME).get(storageKey(userId, algorithm));
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
  if (stored instanceof CryptoKey) {
    return upgradeLegacyKey(userId, algorithm, stored);
  }
  return stored;
}

export const getPrivateKey = async (userId, algorithm = "ECDSA-P256") => {
  const record = await getKeyRecord(userId, algorithm);
  return record?.privateKey ?? null;
}

const generateAndStore = async (userId, algorithm) => {
  const { params, usages } = KEY_PARAMS[algorithm];
  const keyPair = await crypto.subtle.generateKey(params, false, usages);
  await putKeyRecord(userId, algorithm, { privateKey: keyPair.privateKey, publicKey: keyPair.publicKey });

  const spki = await crypto.subtle.exportKey("spki", keyPair.publicKey);
  return { privateKey: keyPair.privateKey, publicKeyBase64: bufferToBase64(spki) };
}

export const registerPublicKey = async (userId, publicKeyBase64, algorithm = "ECDSA-P256") => {
  const res = await fetch(`${CONFIDENTIALITY_CHAIN_URL}/api/file-sharing/keys`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({
      userId,
      publicKey: publicKeyBase64,
      algorithm,
    }),
  });
  if (!res.ok) throw new Error(`Key registration failed: ${res.status}`);
  return res.status; // no body to parse — 201 Created has none
}

// The public half of a stored key pair, in the exact base64 SPKI form
// registerPublicKey uploads — letting us tell whether THIS browser's key is
// among the user's registered keys, not merely whether the user has some key
// registered.
const localPublicKeyBase64 = async (record) =>
  bufferToBase64(await crypto.subtle.exportKey("spki", record.publicKey));

// This device's own public key for an algorithm, in base64 SPKI. Used to
// announce the live session key to peers over the data channel (see the
// meeting session-key handshake). Returns null if this device has no key for
// the algorithm.
export const getLocalPublicKeyBase64 = async (userId, algorithm = "ECDSA-P256") => {
  const record = await getKeyRecord(userId, algorithm);
  if (!record) return null;
  return localPublicKeyBase64(record);
};

// Every public key the backend has on file for this user+algorithm (the key
// history — see PublicKeyEntity), as { publicKey, revokedAt }. Only a definitive
// answer counts: a network or auth hiccup must NOT be read as "no keys
// registered", or it could trigger a spurious mismatch/registration — so this
// throws on an inconclusive response rather than returning an empty list.
const fetchRegisteredKeys = async (userId, algorithm) => {
  const res = await fetch(`${CONFIDENTIALITY_CHAIN_URL}/api/file-sharing/keys/${userId}/${algorithm}/all`, { headers: authHeaders() });
  if (!res.ok) {
    throw new Error(`Key history lookup failed: ${res.status}`);
  }
  const rows = await res.json();
  return Array.isArray(rows) ? rows.filter((r) => r?.publicKey) : [];
};

// Reconciles one algorithm's keypair between this browser and the backend.
// Under the per-device model each browser holds its own keypair; registration
// is additive (the backend keeps key history):
//   - local key present, already registered  → nothing to do
//   - local key present, NOT registered       → register it (additive re-upload;
//                                               fixes a key present locally but
//                                               missing from the backend, e.g.
//                                               after a key-store reset)
//   - local key present, but revoked          → the user revoked this device's
//                                               keys from another device: replace
//                                               it with a new keypair, as below
//   - no local key                            → this is a new device (or first
//                                               login): generate its own keypair
//                                               and register it. Senders encrypt
//                                               to whichever device key is
//                                               announced live in the meeting, so
//                                               a per-device key is exactly right.
// Returns "ok", or "new-device" when a key had to be provisioned for a user who
// already had keys registered elsewhere (used only to surface an awareness notice).
const reconcileKeyPair = async (userId, algorithm) => {
  const localRecord = await getKeyRecord(userId, algorithm);
  const registeredKeys = await fetchRegisteredKeys(userId, algorithm);

  if (localRecord) {
    const localPublic = await localPublicKeyBase64(localRecord);
    const registered = registeredKeys.find((r) => r.publicKey === localPublic);
    if (!registered) {
      await registerPublicKey(userId, localPublic, algorithm);
      return "ok";
    }
    if (!registered.revokedAt) {
      return "ok";
    }
  }

  const userAlreadyHadKeys = registeredKeys.length > 0;
  const { publicKeyBase64 } = await generateAndStore(userId, algorithm);
  try {
    await registerPublicKey(userId, publicKeyBase64, algorithm);
  } catch (err) {
    await deleteKeyRecord(userId, algorithm);
    throw err;
  }
  return userAlreadyHadKeys ? "new-device" : "ok";
};

// Ensures this browser has its signing (ECDSA) and encryption (ECDH) keypairs
// registered. Returns { status: "ok" }, or { status: "new-device" } when a key
// was freshly provisioned for a user who already had keys on other devices —
// the caller surfaces a non-blocking "new device added" awareness notice.
export const ensureUserHasKeys = async (userId) => {
  const ecdsa = await reconcileKeyPair(userId, "ECDSA-P256");
  const ecdh = await reconcileKeyPair(userId, "ECDH-P256");

  const newDevice = ecdsa === "new-device" || ecdh === "new-device";
  return { status: newDevice ? "new-device" : "ok" };
};

// For a lost or stolen device: revokes every key of this user's except this
// browser's own. Files shared before now still verify; anything signed with a
// revoked key from now on is shown as unverified, and no one is sent this
// user's revoked encryption key as their current one. Returns how many keys
// were revoked.
export const revokeOtherDevicesKeys = async (userId) => {
  const keep = [];
  for (const algorithm of Object.keys(KEY_PARAMS)) {
    const publicKey = await getLocalPublicKeyBase64(userId, algorithm);
    if (publicKey) keep.push(publicKey);
  }
  // With nothing to keep, every key of the user's would be revoked.
  if (keep.length < Object.keys(KEY_PARAMS).length) {
    throw new Error("This browser doesn't have its own keys yet. Sign in again first.");
  }
  const res = await fetch(`${CONFIDENTIALITY_CHAIN_URL}/api/file-sharing/keys/revoke-others`, {
    method: "POST",
    headers: authHeaders({ "Content-Type": "application/json" }),
    body: JSON.stringify({ keep }),
  });
  if (!res.ok) throw new Error(`Key revocation failed: ${res.status}`);
  const { revoked } = await res.json();
  return revoked;
};