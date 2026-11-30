// The signalling WebSocket's lifecycle: open it, hand parsed messages to the
// session, and reconnect with backoff when it drops (a network blip, or
// convo-backend restarting or waking from sleep). Factored out of the session
// hook so the reconnect policy doesn't depend on React and can be exercised on
// its own.

// Backoff: 1s, 2s, 4s, 8s, then 10s per attempt — about 95s in total, enough
// to outlast a free-tier backend waking from sleep.
const MAX_RECONNECT_ATTEMPTS = 12;
const MAX_RECONNECT_DELAY_MS = 10_000;

// convo-backend closes with 1008 (policy violation) when the token is missing
// or no longer valid; reconnecting with the same token can't succeed.
const POLICY_VIOLATION = 1008;

export const reconnectDelayMs = (attempt) => Math.min(1000 * 2 ** attempt, MAX_RECONNECT_DELAY_MS);

export const createSignallingConnection = ({
  // Returns a new WebSocket each time it's called (reading the current token).
  openSocket,
  // (ws, { reconnected }) — the socket is open; reconnected is true when this
  // replaces a socket that was in the room before.
  onOpen,
  // (data) — one parsed message from the server.
  onMessage,
  // () — the socket dropped and a reconnect has been scheduled.
  onDisconnected,
  // async () — runs before reopening a socket that had been in the room, e.g.
  // to re-record presence the server cleared when the old socket closed.
  beforeReconnect,
  // ({ sessionExpired }) — no further reconnects will be attempted.
  onGiveUp,
  schedule = setTimeout,
  cancel = clearTimeout,
}) => {
  let socket = null;
  let attempts = 0;
  let timer = null;
  let stopped = false;
  let hasConnected = false;

  const connect = () => {
    const ws = openSocket();
    socket = ws;

    ws.onopen = () => {
      if (stopped) {
        ws.close();
        return;
      }
      const reconnected = hasConnected;
      hasConnected = true;
      attempts = 0;
      onOpen(ws, { reconnected });
    };

    ws.onmessage = (event) => {
      let data;
      try {
        data = JSON.parse(event.data);
      } catch {
        console.error("Ignoring malformed signalling message");
        return;
      }
      onMessage(data);
    };

    ws.onerror = (e) => console.error("WebSocket error:", e);

    ws.onclose = (event) => {
      // Closed on purpose (stop), or a socket that has already been replaced.
      if (stopped || socket !== ws) return;

      const sessionExpired = event.code === POLICY_VIOLATION;
      if (sessionExpired || attempts >= MAX_RECONNECT_ATTEMPTS) {
        stopped = true;
        onGiveUp({ sessionExpired });
        return;
      }

      onDisconnected();
      const delay = reconnectDelayMs(attempts);
      attempts += 1;
      timer = schedule(async () => {
        timer = null;
        if (hasConnected) {
          try {
            await beforeReconnect?.();
          } catch (err) {
            console.error("Preparing to reconnect failed:", err);
          }
        }
        if (!stopped) connect();
      }, delay);
    };
  };

  // Ends the connection for good: no reconnect, and a socket still opening is
  // closed as soon as it opens.
  const stop = () => {
    stopped = true;
    if (timer) {
      cancel(timer);
      timer = null;
    }
    socket?.close();
  };

  return { connect, stop };
};
