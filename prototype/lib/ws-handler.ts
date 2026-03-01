import WebSocket from "ws";
import crypto from "crypto";
import { VoxtralClient } from "./voxtral-client.js";
import { Orchestrator } from "./orchestrator.js";
import { MessageQueue } from "./message-queue.js";
import type { ServerMsg, ClientMsg } from "./ws-protocol.js";
import { log } from "./logger.js";

const WAKE_WORD = "misty";
const WAKE_TIMEOUT_MS = 3000;
const SNAPSHOT_TIMEOUT_MS = 10000;

const MAX_BUFFER = 1024 * 1024; // 1 MB — drop frames for slow viewers

/**
 * Handle an Android glasses sender connection.
 * Relays binary JPEG frames to all browser clients.
 */
export function handleSenderConnection(ws: WebSocket, browserClients: Set<WebSocket>): void {
  let totalFramesRelayed = 0;

  ws.on("message", (data: Buffer, isBinary: boolean) => {
    if (!isBinary) return; // Ignore text messages after handshake

    let sent = 0;
    let dropped = 0;
    for (const client of browserClients) {
      if (client.readyState === WebSocket.OPEN && client.bufferedAmount < MAX_BUFFER) {
        client.send(data, { binary: true });
        sent++;
      } else {
        dropped++;
      }
    }
    totalFramesRelayed++;
    if (totalFramesRelayed % 100 === 0) {
      console.log(`[ws-handler] Frames relayed: ${totalFramesRelayed} (last: ${sent} sent, ${dropped} dropped, ${browserClients.size} viewers)`);
    }
  });

  ws.on("close", () => {
    console.log("[ws-handler] Glasses sender disconnected");
  });

  ws.on("error", (err) => {
    console.error("[ws-handler] Sender WebSocket error:", err.message);
  });
}

/**
 * Handle a browser client connection.
 * @param firstMessage - If the first message was already consumed during role detection, replay it here.
 */
export function handleConnection(ws: WebSocket, apiKey: string, browserClients: Set<WebSocket>, firstMessage?: string): void {
  console.log("[ws-handler] new browser connection");

  const queue = new MessageQueue();

  const send = (msg: ServerMsg) => {
    if (ws.readyState === WebSocket.OPEN) {
      if (msg.type !== "transcription") {
        log("ws_out", msg.type, msg);
      }
      ws.send(JSON.stringify(msg));
    }
  };

  // --- Wake word state ---
  let isAwake = false;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;

  function setAwake(awake: boolean): void {
    if (isAwake === awake) return;
    isAwake = awake;
    console.log(`[ws-handler] wake state: ${awake ? "AWAKE" : "ASLEEP"}`);
    send({ type: "wake_state", awake });
  }

  function renewWakeTimer(): void {
    if (wakeTimer) clearTimeout(wakeTimer);
    wakeTimer = setTimeout(() => {
      setAwake(false);
    }, WAKE_TIMEOUT_MS);
  }

  /**
   * Checks text for wake word. Returns the command text to forward,
   * or null if the message should be dropped (not awake, no wake word).
   */
  function processWakeWord(text: string): string | null {
    const lower = text.toLowerCase();

    // Check if text contains the wake word anywhere (case-insensitive)
    const idx = lower.indexOf(WAKE_WORD);

    if (idx !== -1) {
      // Wake word found — activate and only send what comes after "misty"
      setAwake(true);
      renewWakeTimer();
      const after = text.slice(idx + WAKE_WORD.length).replace(/^[,.!?:;\s]+/, "").trim();
      return after.length > 0 ? after : null;
    }

    if (isAwake) {
      // Already awake — renew timer and pass through
      renewWakeTimer();
      return text;
    }

    // Not awake and no wake word — drop
    return null;
  }

  // --- Snapshot request/response plumbing ---
  const pendingSnapshots = new Map<string, { resolve: (data: string) => void; reject: (err: Error) => void }>();

  function requestSnapshot(): Promise<string> {
    const id = crypto.randomUUID();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingSnapshots.delete(id);
        reject(new Error("Snapshot timed out — is the webcam active?"));
      }, SNAPSHOT_TIMEOUT_MS);

      pendingSnapshots.set(id, {
        resolve: (data) => { clearTimeout(timer); pendingSnapshots.delete(id); resolve(data); },
        reject: (err) => { clearTimeout(timer); pendingSnapshots.delete(id); reject(err); },
      });

      send({ type: "request_snapshot", id });
    });
  }

  // --- Orchestrator ---
  const orchestrator = new Orchestrator(apiKey, queue, {
    onText: (_text) => {
      // TTS placeholder — display is handled by onIoLine
    },
    onIoLine: (source, text) => {
      send({ type: "io_line", source, text });
    },
    onDisplayImage: (url, alt) => {
      send({ type: "display_image", url, alt });
    },
    onRequestSnapshot: () => requestSnapshot(),
    onError: (err) => {
      send({ type: "error", text: err.message });
    },
  });

  // --- Voxtral STT ---
  const voxtral = new VoxtralClient(apiKey);

  voxtral.on("transcription", (data: { kind: "partial" | "final"; text: string }) => {
    send({ type: "transcription", kind: data.kind, text: data.text });

    if (data.kind === "final" && data.text.trim().length > 0) {
      log("inflow", "STT final", { raw: data.text.trim() });
      const command = processWakeWord(data.text.trim());
      if (command) {
        log("inflow", "wake word passed", { command });
        orchestrator.enqueue("user", command);
      }
    }
  });

  voxtral.on("error", (err: Error) => {
    console.error("[ws-handler] voxtral error:", err.message);
    send({ type: "error", text: `STT error: ${err.message}` });
  });

  voxtral.on("close", () => {
    console.log("[ws-handler] voxtral closed, reconnecting...");
    setTimeout(() => void voxtral.connect(), 2000);
  });

  void voxtral.connect();

  // --- Process a parsed client message ---
  function processClientMessage(msg: ClientMsg): void {
    if (msg.type !== "audio_data") {
      log("ws_in", msg.type, msg.type === "send_text" ? { text: (msg as any).text } : { type: msg.type });
    }
    switch (msg.type) {
      case "audio_data":
        voxtral.sendAudio(msg.audio);
        break;
      case "send_text":
        if (msg.text && msg.text.trim().length > 0) {
          const command = processWakeWord(msg.text.trim());
          if (command) {
            orchestrator.enqueue("user", command);
          }
        }
        break;
      case "snapshot_data": {
        const pending = pendingSnapshots.get(msg.id);
        if (pending) {
          pending.resolve(msg.data);
        } else {
          console.warn("[ws-handler] received snapshot_data with unknown id:", msg.id);
        }
        break;
      }
      case "register":
        // Browser identifying itself — already tracked, nothing to do
        break;
      default:
        console.warn("[ws-handler] unknown message type:", (msg as any).type);
    }
  }

  // If server already consumed the first message during role detection, replay it
  if (firstMessage) {
    try {
      const msg: ClientMsg = JSON.parse(firstMessage);
      processClientMessage(msg);
    } catch (e) {
      console.error("[ws-handler] bad replayed message:", e);
    }
  }

  // --- Incoming messages from browser ---
  ws.on("message", (data: WebSocket.Data, isBinary: boolean) => {
    // Ignore binary frames — those are for sender relay, not for browser clients
    if (isBinary) return;

    try {
      const raw = data.toString();
      const msg: ClientMsg = JSON.parse(raw);
      processClientMessage(msg);
    } catch (e) {
      console.error("[ws-handler] bad message:", e);
    }
  });

  // --- Cleanup ---
  ws.on("close", () => {
    console.log("[ws-handler] browser connection closed");
    browserClients.delete(ws);
    voxtral.close();
    orchestrator.closeAll();
  });
}
