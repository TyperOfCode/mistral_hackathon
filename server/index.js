const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 8080;
const wss = new WebSocketServer({ port: PORT });

const senders = new Set();
const viewers = new Set();

wss.on("connection", (ws) => {
  let role = null;

  ws.on("message", (data, isBinary) => {
    // First text message determines role
    if (!role && !isBinary) {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.role === "sender") {
          role = "sender";
          senders.add(ws);
          console.log(`Sender connected (total senders: ${senders.size})`);
        } else if (msg.role === "viewer") {
          role = "viewer";
          viewers.add(ws);
          console.log(`Viewer connected (total viewers: ${viewers.size})`);
        }
      } catch {
        // Ignore malformed first message
      }
      return;
    }

    // Binary frames from senders get relayed to all viewers
    if (role === "sender" && isBinary) {
      for (const viewer of viewers) {
        if (viewer.readyState === 1) {
          viewer.send(data, { binary: true });
        }
      }
    }
  });

  ws.on("close", () => {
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
  });
});

console.log(`Relay server listening on ws://localhost:${PORT}`);
