const WebSocket = require("ws");
const fs = require("fs");
const path = require("path");

const WS_URL = process.argv[2] || "ws://localhost:8080";
const IMAGE_PATH = process.argv[3] || path.join(__dirname, "..", "obama.jpg");
const FPS = parseInt(process.argv[4], 10) || 10;

const frame = fs.readFileSync(IMAGE_PATH);
console.log(`[test-sender] Image: ${IMAGE_PATH} (${(frame.length / 1024).toFixed(1)} KB)`);
console.log(`[test-sender] Target: ${WS_URL}`);
console.log(`[test-sender] FPS: ${FPS}`);

const ws = new WebSocket(WS_URL);

ws.on("open", () => {
  ws.send(JSON.stringify({ role: "sender" }));
  console.log("[test-sender] Connected, streaming...");

  let count = 0;
  const interval = setInterval(() => {
    if (ws.readyState !== WebSocket.OPEN) {
      clearInterval(interval);
      return;
    }
    ws.send(frame);
    count++;
    if (count % 100 === 0) console.log(`[test-sender] Sent ${count} frames`);
  }, 1000 / FPS);
});

ws.on("close", (code, reason) => {
  console.log(`[test-sender] Disconnected: ${code} ${reason}`);
  process.exit(0);
});

ws.on("error", (err) => {
  console.error("[test-sender] Error:", err.message);
  process.exit(1);
});
