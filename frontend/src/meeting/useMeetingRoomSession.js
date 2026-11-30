import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { createLocalMixBus, createWatermarkedPlaybackStream } from "../audio/audioWatermarkSetup";
import { getAuthToken } from "../auth/authSession";
import useMeetingRecording from "./useMeetingRecording";
import { WS_URL } from "../config/apiConfig";
import { makeMeetingEntry, fetchServerCredentials, fetchWatermarkConfig } from "./meetingApi";
import { createDataChannelTransfer } from "./dataChannelTransfer";
import { createPeerConnectionManager } from "./peerConnectionManager";
import { createSignallingConnection } from "./signallingConnection";

// How long to wait before retrying the watermark backend after it fails, so a
// participant who joined before it came online still gets activated once it
// does, instead of being stuck unwatermarked for the rest of the call.
const WATERMARK_RETRY_INTERVAL_MS = 5000;

const useMeetingRoomSession = ({
  roomId,
  command,
  authUser,
  isAudioEnabled,
  isVideoEnabled,
  setIsAudioEnabled,
  setIsVideoEnabled,
  localVideoRef,
  remoteVideosRef,
}) => {
  const navigate = useNavigate();
  const [peers, setPeers] = useState([]);
  const [peerNames, setPeerNames] = useState(new Map());
  const [peerUserIds, setPeerUserIds] = useState(new Map());
  const [peerVideoStates, setPeerVideoStates] = useState(new Map());
  const [peerAudioStates, setPeerAudioStates] = useState(new Map());
  // peerId -> RTCPeerConnection.connectionState, so the UI can show a
  // "connecting / reconnecting / failed" badge instead of a peer just silently
  // being absent or frozen.
  const [peerConnectionStates, setPeerConnectionStates] = useState(new Map());
  const [chatMessages, setChatMessages] = useState([]);
  const [copied, setCopied] = useState(false);
  const [copiedLink, setCopiedLink] = useState(false);
  const [isChatOpen, setIsChatOpen] = useState(false);
  const [hasUnreadChat, setHasUnreadChat] = useState(false);
  // True once the watermarked playback path is actually live. Video is shown
  // as soon as it renders regardless of this flag, and audio is never gated by
  // it either (the fallback path in initPlaybackWatermark keeps audio flowing
  // unwatermarked while this is false). This flag's only remaining job is the
  // in-app recorder: recording depends on the watermark for its traceability
  // guarantee, so the Record button stays disabled until this flips true, at
  // which point the UI also surfaces a one-time "Your audio is being
  // watermarked" notice. Only the success path in initPlaybackWatermark sets
  // this true — the unwatermarked fallback path deliberately does not.
  const [isWatermarkActive, setIsWatermarkActive] = useState(false);
  // Drives the "Your audio is being watermarked" popup. Fires once when the
  // pipeline first activates (covering everyone already in the mix at that
  // point) and again for each subsequent peer whose audio joins the mix while
  // the pipeline is already live (see peerConnectionManager's
  // onRemoteAudioActivated).
  const [showWatermarkNotice, setShowWatermarkNotice] = useState(false);
  // True while the signalling socket is down and being re-established.
  const [isReconnecting, setIsReconnecting] = useState(false);

  const serverRef = useRef(null);
  // The in-flight ICE server request, so overlapping retries share one fetch.
  const credentialsRequestRef = useRef(null);
  const wsRef = useRef(null);
  const signallingRef = useRef(null);
  // Set once the user leaves (or the room unmounts), so setup that is still
  // awaiting the camera or the backend stops instead of joining afterwards.
  const leavingRef = useRef(false);
  const pcRef = useRef(new Map());
  // This client's own signaling peer id (server session id), handed to us by
  // the server on start/join. Needed for the deterministic-initiator rule.
  const selfIdRef = useRef(null);
  // Authoritative roster of who should be in the room: peerId -> userId. Seeded
  // from the join roster / peer-joined events and reconciled against by the
  // retry timer so a lost handshake self-heals instead of leaving a ghost.
  const knownPeersRef = useRef(new Map());
  const reconcileTimerRef = useRef(null);
  const iceCandidatesQueueRef = useRef(new Map());
  const dataChannelsRef = useRef(new Map());
  const incomingTransfersRef = useRef(new Map());
  // peerId -> the peer's live session ECDH public key, announced over the data
  // channel when it opens (the "session-key" handshake). This is the exact
  // device key that peer is using in THIS meeting, so encryption targets the
  // device actually present rather than whatever key is newest in the registry.
  const peerSessionKeysRef = useRef(new Map());
  const rawStreamRef = useRef(null);

  const playbackAudioRef = useRef(null);
  const playbackAudioContextRef = useRef(null);
  const playbackWorkletNodeRef = useRef(null);
  const playbackStreamRef = useRef(null);
  const localMixBusRef = useRef(null);
  // Remote audio tracks that arrived before the mix bus existed (or while it
  // was being rebuilt). Held here and flushed into the bus once it's ready, so
  // a track is never silently dropped — the cause of "I can see them but can't
  // hear them" while their video renders fine.
  const pendingAudioTracksRef = useRef(new Map());
  // Retries initPlaybackWatermark on a timer while the watermark backend isn't
  // reachable yet, so a participant who joined before it came online still
  // gets activated (and notified) once it does.
  const watermarkRetryTimerRef = useRef(null);
  const watermarkNoticeTimerRef = useRef(null);

  // Live mirrors of reactive values the once-constructed helper modules need to
  // read at event time (not construction time): the latest peer names for file
  // provenance display, the current mute/camera flags for offer payloads, and
  // whether the watermark pipeline is live (so a newly-attached peer's audio
  // can be told apart from one attached before the pipeline existed).
  const peerNamesRef = useRef(peerNames);
  const peerUserIdsRef = useRef(peerUserIds);
  const mediaFlagsRef = useRef({ audio: isAudioEnabled, video: isVideoEnabled });
  const isWatermarkActiveRef = useRef(isWatermarkActive);
  useEffect(() => { peerNamesRef.current = peerNames; }, [peerNames]);
  useEffect(() => { peerUserIdsRef.current = peerUserIds; }, [peerUserIds]);
  useEffect(() => {
    mediaFlagsRef.current = { audio: isAudioEnabled, video: isVideoEnabled };
  }, [isAudioEnabled, isVideoEnabled]);
  useEffect(() => { isWatermarkActiveRef.current = isWatermarkActive; }, [isWatermarkActive]);

  // Shows the notice for ~4s. Only ever called from event handlers/async
  // callbacks (never synchronously in an effect body), so this is safe to call
  // straight from initPlaybackWatermark's success path and from the peer
  // manager's onRemoteAudioActivated callback.
  const triggerWatermarkNotice = () => {
    setShowWatermarkNotice(true);
    if (watermarkNoticeTimerRef.current) clearTimeout(watermarkNoticeTimerRef.current);
    watermarkNoticeTimerRef.current = setTimeout(() => setShowWatermarkNotice(false), 4000);
  };

  const {
    isRecording,
    hasRecording,
    toggleRecording,
    stopRecording,
    downloadRecording,
  } = useMeetingRecording({
    localVideoRef,
    recordingSourceStreamRef: playbackStreamRef,
    playbackWorkletNodeRef,
    roomId,
  });

  // Helper modules, constructed once. They close over stable refs and setters,
  // and read anything reactive through the mirror refs above.
  const transferRef = useRef(null);
  if (!transferRef.current) {
    transferRef.current = createDataChannelTransfer({
      authUser,
      roomId,
      dataChannelsRef,
      incomingTransfersRef,
      peerSessionKeysRef,
      peerNamesRef,
      peerUserIdsRef,
      setChatMessages,
    });
  }
  const { setupDataChannel } = transferRef.current;

  const managerRef = useRef(null);
  if (!managerRef.current) {
    managerRef.current = createPeerConnectionManager({
      roomId,
      authUser,
      wsRef,
      pcRef,
      serverRef,
      localVideoRef,
      remoteVideosRef,
      iceCandidatesQueueRef,
      dataChannelsRef,
      incomingTransfersRef,
      selfIdRef,
      knownPeersRef,
      localMixBusRef,
      pendingAudioTracksRef,
      mediaFlagsRef,
      isWatermarkActiveRef,
      onRemoteAudioActivated: triggerWatermarkNotice,
      setupDataChannel,
      setPeers,
      setPeerNames,
      setPeerUserIds,
      setPeerVideoStates,
      setPeerAudioStates,
      setPeerConnectionStates,
    });
  }
  const manager = managerRef.current;

  const closePlaybackOutput = () => {
    playbackAudioContextRef.current?.close?.();
    playbackAudioContextRef.current = null;
    playbackWorkletNodeRef.current = null;
    playbackStreamRef.current = null;
    setIsWatermarkActive(false);

    if (playbackAudioRef.current) {
      playbackAudioRef.current.srcObject = null;
    }
  };

  const copyMeetingId = async () => {
    try {
      await navigator.clipboard.writeText(roomId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch (err) {
      console.error("Failed to copy meeting ID:", err);
    }
  };

  const copyMeetingLink = async () => {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/room/${roomId}`);
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } catch (err) {
      console.error("Failed to copy meeting link:", err);
    }
  };

  const initPlaybackWatermark = async () => {
    // The meeting may already have been left by the time a retry fires.
    if (!localMixBusRef.current) return;

    try {
      const result = await createWatermarkedPlaybackStream({
        mixedStream: localMixBusRef.current.mixedStream,
        loadConfig: (sampleRate) => fetchWatermarkConfig({ roomId, userId: authUser.id, sampleRate }),
      });

      playbackAudioContextRef.current = result.audioContext;
      playbackWorkletNodeRef.current = result.workletNode;
      playbackStreamRef.current = result.stream;

      if (playbackAudioRef.current) {
        playbackAudioRef.current.srcObject = result.stream;
        playbackAudioRef.current.play?.().catch(() => { });
      }
      setIsWatermarkActive(true);
      // Covers everyone whose audio is already mixed in at this moment; any
      // peer who joins afterward is notified individually as their audio
      // attaches to the (now-active) pipeline — see peerConnectionManager's
      // onRemoteAudioActivated.
      triggerWatermarkNotice();
    } catch (err) {
      console.error("Error building playback watermark output:", err);
      // Fall back to unwatermarked audio so the call isn't silent, but do NOT
      // mark the watermark active — the Record button stays disabled since a
      // recording made here wouldn't carry the traceable watermark.
      if (playbackAudioRef.current && localMixBusRef.current) {
        playbackAudioRef.current.srcObject = localMixBusRef.current.mixedStream;
        playbackAudioRef.current.play?.().catch(() => { });
      }
      // The watermark backend may simply not be up yet — keep retrying in the
      // background until it succeeds (or we leave), instead of leaving this
      // participant unwatermarked, unable to record, and never notified for
      // the rest of the call.
      watermarkRetryTimerRef.current = setTimeout(() => {
        initPlaybackWatermark();
      }, WATERMARK_RETRY_INTERVAL_MS);
    }
  };

  // Never throws: without the relay list, peers that can reach each other
  // directly still connect, and the reconcile tick retries the fetch until it
  // succeeds (connections that failed without a relay are then rebuilt).
  const loadServerCredentials = () => {
    if (!credentialsRequestRef.current) {
      credentialsRequestRef.current = fetchServerCredentials()
        .then((credentials) => { serverRef.current = credentials; })
        .catch((err) => console.error("Failed to fetch server credentials:", err))
        .finally(() => { credentialsRequestRef.current = null; });
    }
    return credentialsRequestRef.current;
  };

  const handleSendChat = (msg) => {
    setChatMessages((prev) => [
      ...prev,
      { ...msg, id: Date.now() + Math.random(), isMine: true },
    ]);
  };

  const leaveRoom = () => {
    leavingRef.current = true;
    if (reconcileTimerRef.current) {
      clearInterval(reconcileTimerRef.current);
      reconcileTimerRef.current = null;
    }
    if (watermarkRetryTimerRef.current) {
      clearTimeout(watermarkRetryTimerRef.current);
      watermarkRetryTimerRef.current = null;
    }
    if (watermarkNoticeTimerRef.current) {
      clearTimeout(watermarkNoticeTimerRef.current);
      watermarkNoticeTimerRef.current = null;
    }

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "leave", roomId }));
    }

    knownPeersRef.current.clear();
    pcRef.current.forEach((pc) => pc.close());
    pcRef.current.clear();
    iceCandidatesQueueRef.current.clear();
    remoteVideosRef.current.clear();
    dataChannelsRef.current.clear();
    incomingTransfersRef.current.clear();
    setPeers([]);

    // Closes the socket for good, including one still opening mid-reconnect.
    signallingRef.current?.stop();

    stopRecording();
    closePlaybackOutput();
    localMixBusRef.current?.close();
    localMixBusRef.current = null;

    setIsAudioEnabled(true);
    setIsVideoEnabled(true);
    navigate("/home");
  };

  const toggleAudio = () => {
    const next = !isAudioEnabled;
    rawStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = next;
    });
    setIsAudioEnabled(next);

    // track.enabled is sender-local only and never crosses the wire, so
    // remote peers can't infer mute state from the media track itself —
    // tell them explicitly over the signaling channel.
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: "audio-state",
        roomId,
        payload: { enabled: next },
      }));
    }
  };

  const toggleVideo = () => {
    const next = !isVideoEnabled;
    localVideoRef.current?.srcObject?.getVideoTracks().forEach((track) => {
      track.enabled = next;
    });
    setIsVideoEnabled(next);

    // track.enabled is sender-local only and never crosses the wire, so
    // remote peers can't infer camera-off from the media track itself —
    // tell them explicitly over the signaling channel.
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({
        type: "video-state",
        roomId,
        payload: { enabled: next },
      }));
    }
  };

  useEffect(() => {
    const pcs = pcRef.current;
    const iceQueue = iceCandidatesQueueRef.current;
    const dataChannels = dataChannelsRef.current;
    const incomingTransfers = incomingTransfersRef.current;

    const initialize = async () => {
      // Get the camera/mic first, on its own — a backend hiccup below must
      // never take the local video preview down with it. Previously this was
      // bundled into one Promise.all with the credentials/meeting-entry calls,
      // unguarded: if ANY of the three rejected, the whole thing threw and
      // every line after it (including attaching the local stream) silently
      // never ran — no local video, no remote video, no WebSocket, no error.
      let rawStream;
      try {
        rawStream = await navigator.mediaDevices.getUserMedia({
          video: true,
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
      } catch (err) {
        console.error("Failed to access camera/microphone:", err);
        alert("Could not access your camera/microphone. Check permissions and try again.");
        return;
      }

      // The user may have left while the permission prompt was open.
      if (leavingRef.current) {
        rawStream.getTracks().forEach((track) => track.stop());
        return;
      }

      rawStream.getAudioTracks().forEach((track) => {
        track.enabled = isAudioEnabled;
      });
      rawStream.getVideoTracks().forEach((track) => {
        track.enabled = isVideoEnabled;
      });

      rawStreamRef.current = rawStream;
      if (localVideoRef.current) localVideoRef.current.srcObject = rawStream;

      // Local video is showing at this point regardless of what happens next.
      try {
        await Promise.all([
          loadServerCredentials(),
          makeMeetingEntry({ command, roomId }),
        ]);
      } catch (err) {
        console.error("Failed to join meeting:", err);
        alert(err.userMessage
          ? `Could not join the meeting: ${err.userMessage}.`
          : "Could not join the meeting. Please try again.");
        return;
      }
      // Or while the backend requests were in flight.
      if (leavingRef.current) return;

      const mixBus = createLocalMixBus();
      localMixBusRef.current = mixBus;

      // Flush any remote audio tracks that arrived before the bus existed.
      pendingAudioTracksRef.current.forEach((track, pid) => manager.attachRemoteAudio(pid, track));

      initPlaybackWatermark();

      // No client-side registration call here any more — convo-backend's
      // own meeting-entry flow (makeMeetingEntry, above) already records
      // real presence in meeting_user.

      const handleSignal = async (data) => {
        // Who sent a relayed message, as authenticated by convo-backend — never
        // the userId/name the sender wrote into its own payload. The payload
        // values are only a fallback for a backend that predates the stamped
        // fields.
        const senderUserId = data.fromUserId ?? data.payload?.userId;
        const senderName = data.fromName || data.payload?.name;
        switch (data.type) {
          case "room-not-found":
            alert("Room not found.");
            navigate("/");
            break;
          case "room-already-exists":
            alert("Room already exists.");
            navigate("/");
            break;
          case "room-created":
            selfIdRef.current = data.selfId;
            break;
          case "existing-peers": {
            // Authoritative roster from the server: record everyone already
            // here, then (as the deterministic initiator) offer the peers we're
            // responsible for. Non-initiator pairs wait for the other side's
            // offer; the reconcile timer covers anything that goes missing.
            selfIdRef.current = data.selfId;
            for (const peer of data.peers || []) {
              knownPeersRef.current.set(peer.peerId, peer.userId);
              if (peer.userId) {
                setPeerUserIds((prev) => new Map(prev).set(peer.peerId, peer.userId));
              }
              if (manager.isInitiator(peer.peerId)) {
                await manager.sendOffer(peer.peerId);
              }
            }
            break;
          }
          case "peer-joined":
            knownPeersRef.current.set(data.peerId, data.userId);
            if (data.userId) {
              setPeerUserIds((prev) => new Map(prev).set(data.peerId, data.userId));
            }
            // Only the deterministic initiator offers; the other side answers.
            if (manager.isInitiator(data.peerId)) {
              await manager.sendOffer(data.peerId);
            }
            break;
          case "request-offer":
            // The non-initiator side is missing us; (re)offer if we're the
            // initiator and don't already have a working connection.
            if (manager.isInitiator(data.from)) {
              if (!knownPeersRef.current.has(data.from)) {
                knownPeersRef.current.set(data.from, senderUserId ?? "");
              }
              if (!manager.isConnectionUsable(data.from)) {
                if (pcRef.current.has(data.from)) manager.removePeer(data.from);
                await manager.sendOffer(data.from);
              }
            }
            break;
          case "offer":
            await manager.handleOffer(data.from, senderName, data.payload.offer, data.payload.videoEnabled, senderUserId, data.payload.audioEnabled);
            break;
          case "answer": {
            const pc = pcRef.current.get(data.from);
            if (pc) {
              await pc.setRemoteDescription(new RTCSessionDescription(data.payload.answer));
              await manager.processQueuedCandidates(data.from);
            }
            setPeerNames((prev) => new Map(prev).set(data.from, senderName));
            setPeerUserIds((prev) => new Map(prev).set(data.from, senderUserId));
            setPeerVideoStates((prev) => new Map(prev).set(data.from, data.payload.videoEnabled !== false));
            setPeerAudioStates((prev) => new Map(prev).set(data.from, data.payload.audioEnabled !== false));
            break;
          }
          case "video-state":
            setPeerVideoStates((prev) => new Map(prev).set(data.from, data.payload.enabled));
            break;
          case "audio-state":
            setPeerAudioStates((prev) => new Map(prev).set(data.from, data.payload.enabled));
            break;
          case "ice": {
            const pc = pcRef.current.get(data.from);
            if (pc && pc.remoteDescription) {
              try {
                await pc.addIceCandidate(new RTCIceCandidate(data.payload));
              } catch (err) {
                console.error("ICE error:", err);
              }
            } else {
              if (!iceCandidatesQueueRef.current.has(data.from)) {
                iceCandidatesQueueRef.current.set(data.from, []);
              }
              iceCandidatesQueueRef.current.get(data.from).push(data.payload);
            }
            break;
          }
          case "chat":
            setChatMessages((prev) => [
              ...prev,
              {
                id: Date.now() + Math.random(),
                from: data.from,
                fromName: data.fromName,
                to: data.to === "__everyone__" ? "__everyone__" : authUser.id,
                text: data.text,
                time: data.time,
                isMine: false,
              },
            ]);
            break;
          case "peer-left":
            knownPeersRef.current.delete(data.peerId);
            manager.removePeer(data.peerId);
            break;
        }
      };

      signallingRef.current = createSignallingConnection({
        openSocket: () => {
          const ws = new WebSocket(`${WS_URL}/ws`);
          wsRef.current = ws;
          return ws;
        },
        onOpen: (ws, { reconnected }) => {
          setIsReconnecting(false);
          // The token goes in the first message, not the URL, so access logs
          // never record it. The server handles a socket's messages in
          // order, so start/join can follow straight away.
          ws.send(JSON.stringify({ type: "auth", token: getAuthToken() }));
          // The room existed by the time this client first connected, so a
          // replacement socket always joins it.
          ws.send(JSON.stringify({ type: reconnected ? "join" : command, roomId }));
        },
        onMessage: handleSignal,
        onDisconnected: () => {
          setIsReconnecting(true);
          // The server has told everyone this peer left, and the new socket
          // gets a new peer id, so every peer connection is dropped and rebuilt
          // from the roster that rejoining returns.
          selfIdRef.current = null;
          knownPeersRef.current.clear();
          [...pcRef.current.keys()].forEach((peerId) => manager.removePeer(peerId));
        },
        // The server recorded this user as having left when the socket
        // closed; rejoining records them as present again, as a reload would.
        beforeReconnect: () => makeMeetingEntry({ command: "join", roomId }),
        onGiveUp: ({ sessionExpired }) => {
          setIsReconnecting(false);
          alert(sessionExpired
            ? "Your session has expired. Please sign in again."
            : "Lost connection to the meeting server. Please rejoin the meeting.");
          leaveRoom();
        },
      });
      signallingRef.current.connect();

      // Self-healing pass every 3s: re-attempt any roster peer we're not
      // connected to, and fetch the ICE servers again if that request failed.
      reconcileTimerRef.current = setInterval(() => {
        if (!serverRef.current) loadServerCredentials();
        manager.reconcilePeers();
      }, 3000);
    };

    initialize();

    return () => {
      leavingRef.current = true;
      if (reconcileTimerRef.current) {
        clearInterval(reconcileTimerRef.current);
        reconcileTimerRef.current = null;
      }
      if (watermarkRetryTimerRef.current) {
        clearTimeout(watermarkRetryTimerRef.current);
        watermarkRetryTimerRef.current = null;
      }
      if (watermarkNoticeTimerRef.current) {
        clearTimeout(watermarkNoticeTimerRef.current);
        watermarkNoticeTimerRef.current = null;
      }
      stopRecording();
      closePlaybackOutput();
      localMixBusRef.current?.close();
      localMixBusRef.current = null;
      signallingRef.current?.stop();
      pcs.forEach((pc) => pc.close());
      pcs.clear();
      iceQueue.clear();
      dataChannels.clear();
      incomingTransfers.clear();
      rawStreamRef.current?.getTracks().forEach((track) => track.stop());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    peers,
    peerNames,
    peerUserIds,
    peerSessionKeysRef,
    peerVideoStates,
    peerAudioStates,
    peerConnectionStates,
    chatMessages,
    copied,
    copiedLink,
    isChatOpen,
    hasUnreadChat,
    isWatermarkActive,
    showWatermarkNotice,
    isReconnecting,
    wsRef,
    dataChannelsRef,
    localVideoRef,
    remoteVideosRef,
    playbackAudioRef,
    isRecording,
    hasRecording,
    toggleRecording,
    stopRecording,
    downloadRecording,
    copyMeetingId,
    copyMeetingLink,
    toggleAudio,
    toggleVideo,
    leaveRoom,
    setIsChatOpen,
    setHasUnreadChat,
    handleSendChat,
  };
};

export default useMeetingRoomSession;