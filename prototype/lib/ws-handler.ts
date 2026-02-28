import WebSocket from "ws";
import { VoxtralClient } from "./voxtral-client.js";
import { Orchestrator } from "./orchestrator.js";
import { MessageQueue } from "./message-queue.js";
import type { ServerMsg, ClientMsg } from "./ws-protocol.js";

export function handleConnection(ws: WebSocket, apiKey: string): void {
  console.log("[ws-handler] new connection");

  const queue = new MessageQueue();

  const send = (msg: ServerMsg) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  // --- Orchestrator ---
  const orchestrator = new Orchestrator(apiKey, queue, {
    onText: (_text) => {
      // TTS placeholder — display is handled by onIoLine
    },
    onIoLine: (source, text) => {
      send({ type: "io_line", source, text });
    },
    onError: (err) => {
      send({ type: "error", text: err.message });
    },
  });

  // --- Voxtral STT ---
  const voxtral = new VoxtralClient(apiKey);

  voxtral.on("transcription", (data: { kind: "partial" | "final"; text: string }) => {
    send({ type: "transcription", kind: data.kind, text: data.text });

    if (data.kind === "final" && data.text.trim().length > 0) {
      orchestrator.enqueue("user", data.text.trim());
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

  // --- Incoming messages from browser ---
  ws.on("message", (data: WebSocket.Data) => {
    try {
      const raw = data.toString();
      const msg: ClientMsg = JSON.parse(raw);
      if (msg.type !== "audio_data") {
        console.log("[ws-handler] <<< client msg:", msg.type);
      }
      switch (msg.type) {
        case "audio_data":
          voxtral.sendAudio(msg.audio);
          break;
        case "send_text":
          if (msg.text && msg.text.trim().length > 0) {
            orchestrator.enqueue("user", msg.text.trim());
          }
          break;
        default:
          console.warn("[ws-handler] unknown message type:", (msg as any).type);
      }
    } catch (e) {
      console.error("[ws-handler] bad message:", e);
    }
  });

  // --- Cleanup ---
  ws.on("close", () => {
    console.log("[ws-handler] connection closed");
    voxtral.close();
    orchestrator.closeAll();
  });
}
