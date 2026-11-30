// Receive-side verification, run with real WebCrypto against a fake
// convo-file-sharing service. Each case is a way a received file could be
// passed off as something it isn't, plus the honest shares that must pass.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { verifyIncomingTransfer } from "./verifyIncomingTransfer";
import { signBlock } from "../crypto/signing";
import { computeContentHash, computeFileHash } from "../crypto/hashing";
import { bufferToBase64 } from "../crypto/buffers";

const FILE_SHARING_URL = "http://file-sharing.test";
const people = ["alice", "bob", "carol", "mallory"];
const ids = Object.fromEntries(people.map((p) => [p, crypto.randomUUID()]));
const nameOf = (person) => person[0].toUpperCase() + person.slice(1);
const file = new TextEncoder().encode("quarterly report, confidential").buffer;

const keys = {};
let history;
let historyDown;
let contentHash;

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const fakeFileSharing = async (url) => {
  const path = new URL(String(url), FILE_SHARING_URL).pathname;
  let m;
  if ((m = path.match(/\/api\/file-sharing\/keys\/([^/]+)\/ECDSA-P256\/all$/))) {
    const person = people.find((p) => ids[p] === m[1]);
    return json(200, person ? [{ publicKey: keys[person].spki, algorithm: "ECDSA-P256", revokedAt: keys[person].revokedAt }] : []);
  }
  if ((m = path.match(/\/api\/file-sharing\/transfer\/metadata\/history\/([0-9a-f]+)$/))) {
    return historyDown ? json(503, {}) : json(200, history.filter((e) => e.contentHash === m[1]));
  }
  return json(404, {});
};

// Mirrors provenancePipeline.js: server-issued metadata, then fileHash, then
// the ECDSA signature. `record` stands for the PATCH that completes the share
// on the server; `signer` lets a case sign with the wrong key.
const share = async ({ sender, sessionId, recipients, previousHash = null, record = true, signer = sender }) => {
  const metadata = {
    transferId: crypto.randomUUID(),
    sessionId,
    senderId: ids[sender],
    fileName: "report.pdf",
    fileSize: file.byteLength,
    mimeType: "application/pdf",
    timestamp: new Date().toISOString(),
    previousHash,
    recipients: recipients.map((r) => ids[r]),
  };
  const fileHash = await computeFileHash(file, metadata);
  const signature = await signBlock(fileHash, metadata, keys[signer].privateKey);
  if (record) {
    history.push({
      transferId: metadata.transferId,
      sessionId,
      senderId: ids[sender],
      senderDisplayName: nameOf(sender),
      timestamp: metadata.timestamp,
      previousHash,
      contentHash,
      fileHash,
      signature,
      recipients: recipients.map((r) => ({ userId: ids[r], displayName: nameOf(r) })),
    });
  }
  return { metadata, fileHash, signature };
};

// `from` is the peer whose data channel delivered the file, identified by the
// user id the signalling server stamped on it.
const receive = ({ block, from, to, room, bytes = file }) =>
  verifyIncomingTransfer({
    signedBlock: block,
    fileBytes: bytes,
    baseUrl: FILE_SHARING_URL,
    expectedSenderId: ids[from],
    receiverId: ids[to],
    sessionId: room,
    senderName: nameOf(from),
  });

const outcome = (result) => (result.valid ? `verified as ${result.senderName}` : result.reason);

describe("verifyIncomingTransfer", () => {
  beforeAll(async () => {
    for (const person of people) {
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      keys[person] = {
        privateKey: pair.privateKey,
        spki: bufferToBase64(await crypto.subtle.exportKey("spki", pair.publicKey)),
      };
    }
    contentHash = await computeContentHash(file);
    vi.stubGlobal("localStorage", { getItem: () => "test-token", setItem() {}, removeItem() {} });
    vi.stubGlobal("fetch", fakeFileSharing);
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    history = [];
    historyDown = false;
    for (const person of people) keys[person].revokedAt = null;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("verifies an honest share under the sender's name", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    expect(outcome(await receive({ block, from: "alice", to: "bob", room: "room-1" }))).toBe("verified as Alice");
  });

  it("verifies an honest re-share that continues a recorded parent", async () => {
    const parent = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    const block = await share({ sender: "bob", sessionId: "room-2", recipients: ["carol"], previousHash: parent.fileHash });
    expect(outcome(await receive({ block, from: "bob", to: "carol", room: "room-2" }))).toBe("verified as Bob");
  });

  it("rejects a signed block forwarded by someone other than its signer", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    expect(outcome(await receive({ block, from: "bob", to: "carol", room: "room-2" }))).toBe("sender-mismatch");
  });

  it("rejects a share replayed into a different meeting", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    expect(outcome(await receive({ block, from: "alice", to: "bob", room: "room-2" }))).toBe("session-mismatch");
  });

  it("rejects a share re-sent to someone it does not name", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    expect(outcome(await receive({ block, from: "alice", to: "carol", room: "room-1" }))).toBe("share-not-on-record");
  });

  it("rejects a signed share that was never recorded on the server", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["carol"], record: false });
    expect(outcome(await receive({ block, from: "alice", to: "carol", room: "room-1" }))).toBe("share-not-on-record");
  });

  it("rejects a share whose record another account copied", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"], record: false });
    // Mallory records Alice's transferId, hash and signature on a row of her own naming Carol.
    history.push({
      transferId: block.metadata.transferId,
      sessionId: "room-1",
      senderId: ids.mallory,
      senderDisplayName: "Mallory",
      contentHash,
      fileHash: block.fileHash,
      signature: block.signature,
      previousHash: null,
      recipients: [{ userId: ids.carol, displayName: "Carol" }],
    });
    expect(outcome(await receive({ block, from: "alice", to: "carol", room: "room-1" }))).toBe("share-not-on-record");
  });

  it("rejects file bytes altered in transit", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    const tampered = new TextEncoder().encode("quarterly report, confidentiaL").buffer;
    expect(outcome(await receive({ block, from: "alice", to: "bob", room: "room-1", bytes: tampered }))).toBe(
      "hash-mismatch"
    );
  });

  it("rejects a share whose parent is missing from the history", async () => {
    const block = await share({ sender: "bob", sessionId: "room-2", recipients: ["carol"], previousHash: "ab".repeat(32) });
    expect(outcome(await receive({ block, from: "bob", to: "carol", room: "room-2" }))).toBe("chain-broken");
  });

  it("rejects a share signed with someone else's key", async () => {
    const block = await share({ sender: "bob", sessionId: "room-2", recipients: ["carol"], signer: "mallory" });
    expect(outcome(await receive({ block, from: "bob", to: "carol", room: "room-2" }))).toBe("invalid-signature");
  });

  it("fails closed when the file-sharing service is unreachable", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    historyDown = true;
    expect(outcome(await receive({ block, from: "alice", to: "bob", room: "room-1" }))).toBe("chain-lookup-failed");
  });

  // The server sends its times with microseconds.
  const serverTime = (ms) => new Date(ms).toISOString().replace("Z", "417Z");

  it("still verifies a share recorded before the sender revoked the key", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    history.at(-1).timestamp = serverTime(Date.now() - 60_000);
    keys.alice.revokedAt = serverTime(Date.now());
    expect(outcome(await receive({ block, from: "alice", to: "bob", room: "room-1" }))).toBe("verified as Alice");
  });

  it("rejects a share recorded after the sender revoked the key", async () => {
    const block = await share({ sender: "alice", sessionId: "room-1", recipients: ["bob"] });
    history.at(-1).timestamp = serverTime(Date.now());
    keys.alice.revokedAt = serverTime(Date.now() - 60_000);
    expect(outcome(await receive({ block, from: "alice", to: "bob", room: "room-1" }))).toBe("key-revoked");
  });
});
