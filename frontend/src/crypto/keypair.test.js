// Key storage, against an in-memory IndexedDB and a stand-in for
// convo-file-sharing's key registry.
import "fake-indexeddb/auto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureUserHasKeys, getLocalPublicKeyBase64, getPrivateKey, revokeOtherDevicesKeys } from "./keypair";
import { bufferToBase64 } from "./buffers";

const ECDSA = { name: "ECDSA", namedCurve: "P-256" };
const ECDH = { name: "ECDH", namedCurve: "P-256" };

let registry;
let registrations;
let revocationRequests;

const fakeKeyRegistry = async (url, init = {}) => {
  const path = new URL(String(url), "http://file-sharing.test").pathname;
  if (init.method === "POST" && path.endsWith("/api/file-sharing/keys/revoke-others")) {
    const { keep } = JSON.parse(init.body);
    revocationRequests.push(keep);
    const revoked = registry.filter((r) => !r.revokedAt && !keep.includes(r.publicKey));
    revoked.forEach((r) => { r.revokedAt = new Date().toISOString(); });
    return new Response(JSON.stringify({ revoked: revoked.length }), { status: 200 });
  }
  if (init.method === "POST" && path.endsWith("/api/file-sharing/keys")) {
    const { userId, publicKey, algorithm } = JSON.parse(init.body);
    registrations.push(algorithm);
    registry.push({ userId, publicKey, algorithm });
    return new Response(null, { status: 201 });
  }
  const m = path.match(/\/api\/file-sharing\/keys\/([^/]+)\/([^/]+)\/all$/);
  if (m) {
    const rows = registry.filter((r) => r.userId === m[1] && r.algorithm === m[2]);
    return new Response(JSON.stringify(rows), { status: 200, headers: { "Content-Type": "application/json" } });
  }
  return new Response("{}", { status: 404 });
};

const putRaw = (key, value) =>
  new Promise((resolve, reject) => {
    const open = indexedDB.open("convo-keys", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("keypairs");
    open.onsuccess = () => {
      const tx = open.result.transaction("keypairs", "readwrite");
      tx.objectStore("keypairs").put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    };
  });

const exportable = async (key) => {
  try {
    await crypto.subtle.exportKey("jwk", key);
    return true;
  } catch {
    return false;
  }
};

const spkiBase64 = async (publicKey) => bufferToBase64(await crypto.subtle.exportKey("spki", publicKey));

const signsFor = async (privateKey, publicKey) => {
  const data = new TextEncoder().encode("share");
  const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, data);
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, publicKey, signature, data);
};

describe("key storage", () => {
  beforeAll(() => {
    vi.stubGlobal("localStorage", { getItem: () => "test-token", setItem() {}, removeItem() {} });
    vi.stubGlobal("fetch", fakeKeyRegistry);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    registry = [];
    registrations = [];
    revocationRequests = [];
  });

  it("generates private keys that cannot be exported but still sign and derive", async () => {
    const userId = crypto.randomUUID();
    expect(await ensureUserHasKeys(userId)).toEqual({ status: "ok" });
    expect(registrations).toEqual(["ECDSA-P256", "ECDH-P256"]);

    const signingKey = await getPrivateKey(userId, "ECDSA-P256");
    const ecdhKey = await getPrivateKey(userId, "ECDH-P256");
    expect(signingKey.extractable).toBe(false);
    expect(ecdhKey.extractable).toBe(false);
    expect(await exportable(signingKey)).toBe(false);
    expect(await exportable(ecdhKey)).toBe(false);

    const registeredSigningKey = await crypto.subtle.importKey(
      "spki",
      Uint8Array.from(atob(registry[0].publicKey), (c) => c.charCodeAt(0)),
      ECDSA,
      true,
      ["verify"]
    );
    expect(await signsFor(signingKey, registeredSigningKey)).toBe(true);

    const peer = await crypto.subtle.generateKey(ECDH, false, ["deriveBits"]);
    await expect(crypto.subtle.deriveBits({ name: "ECDH", public: peer.publicKey }, ecdhKey, 256)).resolves.toBeDefined();
  });

  it("makes a key stored by an earlier version non-exportable, keeping the same key pair", async () => {
    const userId = crypto.randomUUID();
    const signing = await crypto.subtle.generateKey(ECDSA, true, ["sign", "verify"]);
    const ecdh = await crypto.subtle.generateKey(ECDH, true, ["deriveKey", "deriveBits"]);
    await putRaw(`${userId}:ECDSA-P256`, signing.privateKey);
    await putRaw(`${userId}:ECDH-P256`, ecdh.privateKey);
    registry.push(
      { userId, publicKey: await spkiBase64(signing.publicKey), algorithm: "ECDSA-P256" },
      { userId, publicKey: await spkiBase64(ecdh.publicKey), algorithm: "ECDH-P256" }
    );

    expect(await ensureUserHasKeys(userId)).toEqual({ status: "ok" });
    expect(registrations).toEqual([]);

    const upgraded = await getPrivateKey(userId, "ECDSA-P256");
    expect(upgraded.extractable).toBe(false);
    expect(await signsFor(upgraded, signing.publicKey)).toBe(true);
    expect((await getPrivateKey(userId, "ECDH-P256")).extractable).toBe(false);
    expect(await getLocalPublicKeyBase64(userId, "ECDH-P256")).toBe(await spkiBase64(ecdh.publicKey));
  });

  it("returns no key for a device that has none", async () => {
    const userId = crypto.randomUUID();
    expect(await getPrivateKey(userId, "ECDSA-P256")).toBeNull();
    expect(await getLocalPublicKeyBase64(userId, "ECDH-P256")).toBeNull();
  });

  it("revokes every other device's keys, keeping exactly this browser's", async () => {
    const userId = crypto.randomUUID();
    await ensureUserHasKeys(userId);
    const lostLaptop = [
      { userId, publicKey: "lost-laptop-ecdsa", algorithm: "ECDSA-P256" },
      { userId, publicKey: "lost-laptop-ecdh", algorithm: "ECDH-P256" },
    ];
    registry.push(...lostLaptop);

    expect(await revokeOtherDevicesKeys(userId)).toBe(2);
    expect(revocationRequests).toEqual([[
      await getLocalPublicKeyBase64(userId, "ECDSA-P256"),
      await getLocalPublicKeyBase64(userId, "ECDH-P256"),
    ]]);
    expect(lostLaptop.every((r) => r.revokedAt)).toBe(true);
    expect(registry.filter((r) => !lostLaptop.includes(r)).every((r) => !r.revokedAt)).toBe(true);
  });

  it("refuses to revoke from a browser that has no keys of its own", async () => {
    await expect(revokeOtherDevicesKeys(crypto.randomUUID())).rejects.toThrow("doesn't have its own keys");
    expect(revocationRequests).toEqual([]);
  });

  it("gives a device whose keys were revoked from another device new keys", async () => {
    const userId = crypto.randomUUID();
    await ensureUserHasKeys(userId);
    const oldPublicKey = await getLocalPublicKeyBase64(userId, "ECDSA-P256");
    registry.forEach((r) => { r.revokedAt = new Date().toISOString(); });
    registrations = [];

    expect(await ensureUserHasKeys(userId)).toEqual({ status: "new-device" });
    expect(registrations).toEqual(["ECDSA-P256", "ECDH-P256"]);
    const newPublicKey = await getLocalPublicKeyBase64(userId, "ECDSA-P256");
    expect(newPublicKey).not.toBe(oldPublicKey);
    expect(registry.find((r) => r.publicKey === newPublicKey).revokedAt).toBeFalsy();
  });
});
