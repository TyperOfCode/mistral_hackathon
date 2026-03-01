// DEPRECATED: This standalone relay server is superseded by prototype/server.ts
// which now handles both video frame relay and the voice/orchestrator/agent pipeline.
// See prototype/lib/ws-handler.ts for the merged relay logic.
// Kept as reference — will be removed in a future cleanup.

const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const MAX_BUFFER = 1024 * 1024; // 1 MB — drop frames for slow viewers
const MAX_SENDERS = 1;
const HANDSHAKE_TIMEOUT_MS = 5000;

const wss = new WebSocketServer({ port: PORT, maxPayload: 2 * 1024 * 1024 });

const senders = new Set();
const viewers = new Set();

let totalFramesRelayed = 0;

console.log(`[relay] Server listening on ws://localhost:${PORT}`);
console.log(`[relay] Max senders: ${MAX_SENDERS}, max payload: 512KB, viewer buffer limit: 1MB`);

wss.on("connection", (ws, req) => {
  const clientAddr = req.socket.remoteAddress;
  let role = null;

  console.log(`[relay] New connection from ${clientAddr}`);

  // Terminate connections that don't identify within timeout
  const handshakeTimer = setTimeout(() => {
    if (!role) {
      console.log(`[relay] Handshake timeout for ${clientAddr}, terminating`);
      ws.terminate();
    }
  }, HANDSHAKE_TIMEOUT_MS);

  ws.on("message", (data, isBinary) => {
    // First text message determines role
    if (!role && !isBinary) {
      const raw = data.toString();
      try {
        const msg = JSON.parse(raw);
        if (typeof msg !== "object" || msg === null || typeof msg.role !== "string") {
          console.warn(`[relay] Invalid handshake from ${clientAddr}: missing or non-string role`);
          return;
        }
        if (msg.role === "sender") {
          if (senders.size >= MAX_SENDERS) {
            console.warn(`[relay] Sender rejected from ${clientAddr}: max senders (${MAX_SENDERS}) reached`);
            ws.close(4001, "Maximum senders reached");
            clearTimeout(handshakeTimer);
            return;
          }
          role = "sender";
          senders.add(ws);
          clearTimeout(handshakeTimer);
          console.log(`[relay] Sender connected from ${clientAddr} (total senders: ${senders.size})`);
        } else if (msg.role === "viewer") {
          role = "viewer";
          viewers.add(ws);
          clearTimeout(handshakeTimer);
          console.log(`[relay] Viewer connected from ${clientAddr} (total viewers: ${viewers.size})`);
        } else {
          console.warn(`[relay] Unknown role "${msg.role}" from ${clientAddr}`);
        }
      } catch {
        console.warn(`[relay] Malformed handshake JSON from ${clientAddr}: ${raw.slice(0, 100)}`);
      }
      return;
    }

    // Binary frames from senders get relayed to all viewers
    if (role === "sender" && isBinary) {
      let sent = 0;
      let dropped = 0;
      for (const viewer of viewers) {
        if (viewer.readyState === 1 && viewer.bufferedAmount < MAX_BUFFER) {
          viewer.send(data, { binary: true });
          sent++;
        } else {
          dropped++;
        }
      }
      totalFramesRelayed++;
      if (totalFramesRelayed % 100 === 0) {
        console.log(`[relay] Frames relayed: ${totalFramesRelayed} (last: ${sent} sent, ${dropped} dropped, ${viewers.size} viewers)`);
      }
    }
  });

  ws.on("close", () => {
    clearTimeout(handshakeTimer);
    if (role === "sender") {
      senders.delete(ws);
      console.log(`[relay] Sender disconnected from ${clientAddr} (total senders: ${senders.size})`);
    } else if (role === "viewer") {
      viewers.delete(ws);
      console.log(`[relay] Viewer disconnected from ${clientAddr} (total viewers: ${viewers.size})`);
    } else {
      console.log(`[relay] Unidentified connection closed from ${clientAddr}`);
    }
  });

  ws.on("error", (err) => {
    console.error(`[relay] WebSocket error (${role || "unknown"}) from ${clientAddr}:`, err.message);
    // ws "close" event fires after "error", cleanup happens there
    ws.terminate();
  });
});
