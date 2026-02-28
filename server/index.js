const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const MAX_BUFFER = 1024 * 1024; // 1 MB — drop frames for slow viewers
const MAX_SENDERS = 1;
const HANDSHAKE_TIMEOUT_MS = 5000;

const wss = new WebSocketServer({ port: PORT, maxPayload: 512 * 1024 });

const senders = new Set();
const viewers = new Set();

wss.on("connection", (ws) => {
  let role = null;

  // Terminate connections that don't identify within timeout
  const handshakeTimer = setTimeout(() => {
    if (!role) {
      ws.terminate();
    }
  }, HANDSHAKE_TIMEOUT_MS);

  ws.on("message", (data, isBinary) => {
    // First text message determines role
    if (!role && !isBinary) {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.role === "sender") {
          if (senders.size >= MAX_SENDERS) {
            ws.close(4001, "Maximum senders reached");
            clearTimeout(handshakeTimer);
            return;
          }
          role = "sender";
          senders.add(ws);
          clearTimeout(handshakeTimer);
          console.log(`Sender connected (total senders: ${senders.size})`);
        } else if (msg.role === "viewer") {
          role = "viewer";
          viewers.add(ws);
          clearTimeout(handshakeTimer);
          console.log(`Viewer connected (total viewers: ${viewers.size})`);
        }
        // Invalid roles: handshake timer stays active → connection terminated after timeout
      } catch {
        // Ignore malformed first message
      }
      return;
    }

    // Binary frames from senders get relayed to all viewers
    if (role === "sender" && isBinary) {
      for (const viewer of viewers) {
        if (viewer.readyState === 1 && viewer.bufferedAmount < MAX_BUFFER) {
          viewer.send(data, { binary: true });
        }
      }
    }
  });

  ws.on("close", () => {
    clearTimeout(handshakeTimer);
    if (role === "sender") {
      senders.delete(ws);
      console.log(`Sender disconnected (total senders: ${senders.size})`);
    } else if (role === "viewer") {
      viewers.delete(ws);
      console.log(`Viewer disconnected (total viewers: ${viewers.size})`);
    }
  });

  ws.on("error", (err) => {
    console.error(`WebSocket error (${role || "unknown"}):`, err.message);
    if (role === "sender") senders.delete(ws);
    else if (role === "viewer") viewers.delete(ws);
    ws.terminate();
  });
});

console.log(`Relay server listening on ws://localhost:${PORT}`);
