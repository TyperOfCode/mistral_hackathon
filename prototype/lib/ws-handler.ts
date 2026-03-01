import WebSocket from "ws";
import crypto from "crypto";
import { VoxtralClient } from "./voxtral-client.js";
import { Orchestrator } from "./orchestrator.js";
import { MessageQueue } from "./message-queue.js";
import type { ServerMsg, ClientMsg } from "./ws-protocol.js";
import { log } from "./logger.js";
import { TtsClient } from "./tts-client.js";

const WAKE_WORD = "misty";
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
  const tts = new TtsClient();

  const send = (msg: ServerMsg) => {
    if (ws.readyState === WebSocket.OPEN) {
      if (msg.type !== "transcription") {
        log("ws_out", msg.type, msg);
      }
      ws.send(JSON.stringify(msg));
    }
  };

  // --- Wake word state ---
  // Every utterance MUST contain the wake word "misty" to be processed.
  // No "stay awake" mode — this prevents ambient speech from being forwarded.
  let lastWakeState = false;

  function sendWakeState(awake: boolean): void {
    if (lastWakeState === awake) return;
    lastWakeState = awake;
    console.log(`[ws-handler] wake state: ${awake ? "AWAKE" : "ASLEEP"}`);
    send({ type: "wake_state", awake });
    if (awake) {
      tts.stop();
      send({ type: "tts_stop" });
    }
  }

  /**
   * Checks text for wake word. Returns the command text to forward,
   * or null if the message should be dropped (no wake word found).
   *
   * Every single utterance must contain "misty" — there is no persistent
   * awake state. This prevents ambient speech from being processed.
   *
   * The wake word must appear within the first WAKE_WINDOW words of the
   * utterance (command-style address like "Misty, build X" or "Hey Misty,
   * do Y"). Casual mid-sentence mentions ("So Misty is cool") are ignored.
   */
  const WAKE_WINDOW = 2; // "misty" must be in the first 2 words

  function processWakeWord(text: string): string | null {
    const lower = text.toLowerCase().trim();
    const words = lower.split(/\s+/);

    // Check if "misty" appears within the first WAKE_WINDOW words
    let found = false;
    for (let i = 0; i < Math.min(words.length, WAKE_WINDOW); i++) {
      const cleaned = words[i].replace(/[,.!?;:'"]/g, "");
      if (cleaned === WAKE_WORD) {
        found = true;
        break;
      }
    }

    if (!found) {
      // No wake word at start — drop this utterance entirely
      sendWakeState(false);
      return null;
    }

    // Wake word found near start — extract the command after "misty"
    sendWakeState(true);
    const idx = lower.indexOf(WAKE_WORD);
    const after = text.slice(idx + WAKE_WORD.length).replace(/^[,.!?:;\s]+/, "").trim();
    return after.length > 0 ? after : null;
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
    onText: async (text) => {
      const audio = await tts.speak(text);
      if (audio) {
        send({ type: "tts_audio", audio });
      }
    },
    onIoLine: (source, text) => {
      send({ type: "io_line", source, text });
    },
    onDisplayImage: (url, alt) => {
      send({ type: "display_image", url, alt });
    },
    onOpenUrl: (url) => {
      send({ type: "open_url", url });
    },
    onRequestSnapshot: () => requestSnapshot(),
    onStatusUpdate: (entity, state, label) => {
      send({ type: "status_update", entity, state, label } as any);
    },
    onBusyStateChange: (_busy) => {
      // No-op: wake state is now per-utterance, not timer-based
    },
    onError: (err) => {
      send({ type: "error", text: err.message });
    },
  });

  // --- Voxtral STT ---
  const voxtral = new VoxtralClient(apiKey);

  voxtral.on("transcription", (data: { kind: "partial" | "final"; text: string }) => {
    send({ type: "transcription", kind: data.kind, text: data.text });
    // Transcriptions are forwarded to the client for accumulation.
    // The client sends the full utterance back as send_text after a silence gap,
    // where processWakeWord checks for the wake word before enqueueing.
    // We do NOT enqueue here — doing so would double-process messages and
    // can miss the wake word when Voxtral splits it across chunk boundaries.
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
    tts.stop();
    voxtral.close();
    orchestrator.closeAll();
  });
}
