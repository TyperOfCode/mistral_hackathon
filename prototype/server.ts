import http from "http";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { WebSocketServer, WebSocket } from "ws";
import { handleConnection, handleSenderConnection } from "./lib/ws-handler.js";

// Load .env.local
const __dirname = path.dirname(fileURLToPath(import.meta.url));
try {
  const envPath = path.join(__dirname, ".env.local");
  const envContent = fs.readFileSync(envPath, "utf-8");
  for (const line of envContent.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
} catch {}

const PORT = parseInt(process.env.PORT || "3000", 10);
const MISTRAL_API_KEY = process.env.MISTRAL_API_KEY;

if (!MISTRAL_API_KEY) {
  console.error("MISTRAL_API_KEY env var required. Set it in .env.local or export it.");
  process.exit(1);
}

// MIME types for static file serving
const MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "application/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

// Sandbox directory (for serving agent-created files like images)
const SANDBOX_DIR = path.join(__dirname, "..", "sandbox");

// Static file server
const server = http.createServer((req, res) => {
  const safePath = req.url!.split("?")[0]; // strip query string

  // Serve files from sandbox directory (e.g. images created by agents)
  if (safePath.startsWith("/sandbox/")) {
    const relativePath = safePath.slice("/sandbox/".length);
    const filePath = path.join(SANDBOX_DIR, relativePath);

    // Prevent directory traversal
    if (!filePath.startsWith(SANDBOX_DIR)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }

    const ext = path.extname(filePath);
    const contentType = MIME[ext] || "application/octet-stream";

    fs.readFile(filePath, (err, data) => {
      if (err) {
        res.writeHead(err.code === "ENOENT" ? 404 : 500);
        res.end(err.code === "ENOENT" ? "Not found" : "Server error");
        return;
      }
      res.writeHead(200, { "Content-Type": contentType });
      res.end(data);
    });
    return;
  }

  let filePath = path.join(__dirname, "public", safePath === "/" ? "index.html" : safePath);

  const ext = path.extname(filePath);
  const contentType = MIME[ext] || "application/octet-stream";

  fs.readFile(filePath, (err, data) => {
    if (err) {
      // Try index.html for SPA-style routing
      if (err.code === "ENOENT") {
        res.writeHead(404);
        res.end("Not found");
      } else {
        res.writeHead(500);
        res.end("Server error");
      }
      return;
    }
    res.writeHead(200, { "Content-Type": contentType });
    res.end(data);
  });
});

// WebSocket server (noServer mode for path routing)
const wss = new WebSocketServer({ noServer: true });

// Track browser clients for video frame relay
const browserClients = new Set<WebSocket>();

const HANDSHAKE_TIMEOUT_MS = 5000;

server.on("upgrade", (req, socket, head) => {
  const url = new URL(req.url!, `http://${req.headers.host}`);

  if (url.pathname === "/ws") {
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit("connection", ws, req);
    });
  } else {
    // Not our WebSocket — destroy
    socket.destroy();
  }
});

wss.on("connection", (ws: WebSocket) => {
  // Wait for first message to determine if this is a sender (Android) or browser client.
  // Android sends { role: "sender" } as first message.
  // Browser clients send JSON messages (audio_data, send_text, etc.) as first message.
  let identified = false;

  const handshakeTimer = setTimeout(() => {
    if (!identified) {
      // No handshake received — assume browser client (backward compat)
      identified = true;
      browserClients.add(ws);
      handleConnection(ws, MISTRAL_API_KEY!, browserClients);
    }
  }, HANDSHAKE_TIMEOUT_MS);

  ws.once("message", (data: Buffer, isBinary: boolean) => {
    if (identified) return;

    // Binary first message — not a valid handshake, treat as browser
    if (isBinary) {
      identified = true;
      clearTimeout(handshakeTimer);
      browserClients.add(ws);
      handleConnection(ws, MISTRAL_API_KEY!, browserClients);
      return;
    }

    const raw = data.toString();
    try {
      const msg = JSON.parse(raw);
      if (msg.role === "sender") {
        // Android glasses sender
        identified = true;
        clearTimeout(handshakeTimer);
        console.log("[server] Glasses sender connected");
        handleSenderConnection(ws, browserClients);
        return;
      }
    } catch {
      // Not valid JSON — fall through to browser handling
    }

    // First message is a regular client message — this is a browser client
    identified = true;
    clearTimeout(handshakeTimer);
    browserClients.add(ws);
    handleConnection(ws, MISTRAL_API_KEY!, browserClients, raw);
  });
});

server.listen(PORT, () => {
  console.log(`\n  Misty server running at http://localhost:${PORT}\n`);
});
