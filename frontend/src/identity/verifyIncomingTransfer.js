// 5.2 — Orchestrates verification + identity mapping for a received file.
//
// This is the single entry point meeting/dataChannelTransfer.js calls once a file
// has been reassembled and unwrapped. It does NOT re-implement hashing,
// signing, or chain-linking — it just calls each module in order, and only
// proceeds to identity mapping once every check has passed (§5.2 Task 4 —
// never map identity on untrusted data).
//
// A valid signature alone only proves who signed the block, not who sent it
// to us: a signed block can be kept and re-sent by anyone it reached. So a
// file is verified only if the peer who delivered it is the signer, the share
// was made in this meeting, and convo-file-sharing holds that exact share
// (the server-issued transferId the sender signed) naming us as a recipient.
// The sender completes that record before sending a single byte, so honest
// transfers always pass; forwarded, replayed, or unrecorded hand-offs don't.

import { fetchKeyHistory, verifySignatureAsOf } from "../crypto/verify";
import { fetchChainHistory } from "../pipeline/chainReconstruct";
import { verifyBlockHash, verifyChainLinkage } from "../pipeline/hashVerify";
import { computeContentHash } from "../crypto/hashing";

const rejected = (reason) => ({
  valid: false,
  reason,
  senderName: null,
  timestamp: null,
});

/**
 * @param {object} params
 * @param {object} params.signedBlock       { metadata, fileHash, signature } — from unwrapPayload
 * @param {ArrayBuffer} params.fileBytes
 * @param {string} params.baseUrl           confidentiality service base URL (same one
 *                                          provenancePipeline.js uses for
 *                                          /api/file-sharing/transfer/metadata/history/{contentHash})
 * @param {string} params.expectedSenderId  user id of the peer whose data channel delivered
 *                                          the file, as stamped by the signalling server
 * @param {string} params.receiverId        this user's id
 * @param {string} params.sessionId         the meeting this file was received in (roomId)
 * @param {string} [params.senderName]      display name of the delivering peer
 */
export const verifyIncomingTransfer = async ({
  signedBlock,
  fileBytes,
  baseUrl,
  expectedSenderId,
  receiverId,
  sessionId,
  senderName,
}) => {
  const { metadata } = signedBlock;

  // 5.1 Task 1: cheapest, local check first — no point verifying chain
  // linkage or signature on a file that's already corrupt.
  const hashOk = await verifyBlockHash(signedBlock, fileBytes);
  if (!hashOk) {
    return rejected("hash-mismatch");
  }

  // Local checks against who delivered the file and where.
  if (!expectedSenderId || metadata.senderId !== expectedSenderId) {
    return rejected("sender-mismatch");
  }
  if (metadata.sessionId !== sessionId) {
    return rejected("session-mismatch");
  }

  // 5.1 Task 2 (revised): check against the backend's durable history for
  // this content rather than anything seen locally. contentHash is the same
  // content-addressed hash the sender PATCHes to the backend, so it's stable
  // across sessions and independent of this block's own metadata.
  let history, contentHash;
  try {
    contentHash = await computeContentHash(fileBytes);
    history = await fetchChainHistory(contentHash, baseUrl);
  } catch (err) {
    console.error("Durable chain history lookup failed:", err);
    // Fail closed: if we can't confirm the share against the backend,
    // don't silently accept it.
    return rejected("chain-lookup-failed");
  }

  // The share itself must be on record, as signed, naming this receiver. A
  // transferId row's sender is the account that created it, so matching both
  // ignores rows another account recorded with a copied hash and signature.
  const record = history.find((entry) => entry.transferId === metadata.transferId);
  const onRecord =
    record != null &&
    record.senderId === metadata.senderId &&
    record.fileHash === signedBlock.fileHash &&
    (record.recipients ?? []).some((recipient) => recipient.userId === receiverId);
  if (!onRecord) {
    return rejected("share-not-on-record");
  }

  const priorBlock = metadata.previousHash
    ? history.find((entry) => entry.fileHash === metadata.previousHash) ?? null
    : null;
  if (!verifyChainLinkage(signedBlock, priorBlock)) {
    return rejected("chain-broken");
  }

  // Anisa's 2.4 — signature verification, against the sender's full key
  // history so a file signed with a since-rotated key still verifies, except
  // keys the sender had revoked before the server recorded this share.
  const keyHistory = await fetchKeyHistory(metadata.senderId);
  const sigResult = await verifySignatureAsOf(
    signedBlock.signature,
    signedBlock.fileHash,
    metadata,
    keyHistory,
    record.timestamp
  );

  if (!sigResult.valid) {
    return rejected(sigResult.reason ?? "invalid-signature");
  }

  // 5.2 Task 1: identity mapping only after every check passed. The signer is
  // the delivering peer, so the peer's server-stamped name is the signer's;
  // the server's record names them too if the peer's name hasn't arrived yet.
  return {
    valid: true,
    reason: null,
    senderName: senderName || record.senderDisplayName || "Unknown sender",
    sessionName: sessionId,
    timestamp: metadata.timestamp,
    contentHash,
  };
};
