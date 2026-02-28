import WebSocket from "ws";
import { EventEmitter } from "events";

export interface VoxtralEvents {
  transcription: (data: { kind: "partial" | "final"; text: string }) => void;
  error: (err: Error) => void;
  close: () => void;
  open: () => void;
}

export class VoxtralClient extends EventEmitter {
  private ws: WebSocket | null = null;
  private apiKey: string;
  private url: string;

  constructor(apiKey: string) {
    super();
    this.apiKey = apiKey;
    this.url = "wss://api.mistral.ai/v1/realtime";
  }

  connect(): void {
    this.ws = new WebSocket(this.url, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });

    this.ws.on("open", () => {
      console.log("[voxtral] connected");
      // Configure session for transcription
      this.send({
        type: "session.update",
        session: {
          model: "mistral-small-latest",
          modalities: ["text"],
          input_audio_format: "pcm16",
          input_audio_sample_rate: 16000,
          turn_detection: {
            type: "server_vad",
            silence_duration_ms: 500,
          },
        },
      });
      this.emit("open");
    });

    this.ws.on("message", (data: WebSocket.Data) => {
      try {
        const msg = JSON.parse(data.toString());
        this.handleMessage(msg);
      } catch (e) {
        console.error("[voxtral] parse error:", e);
      }
    });

    this.ws.on("error", (err: Error) => {
      console.error("[voxtral] ws error:", err.message);
      this.emit("error", err);
    });

    this.ws.on("close", () => {
      console.log("[voxtral] disconnected");
      this.emit("close");
    });
  }

  private handleMessage(msg: any): void {
    // Log all message types for debugging
    console.log("[voxtral] recv:", msg.type, JSON.stringify(msg).slice(0, 200));

    switch (msg.type) {
      // Standard Realtime API events
      case "conversation.item.input_audio_transcription.delta":
        this.emit("transcription", { kind: "partial", text: msg.delta || msg.text || "" });
        break;
      case "conversation.item.input_audio_transcription.completed":
        this.emit("transcription", { kind: "final", text: msg.transcript || msg.text || "" });
        break;

      // Alternative event names (Voxtral-specific)
      case "transcription.delta":
        this.emit("transcription", { kind: "partial", text: msg.delta || msg.text || "" });
        break;
      case "transcription.done":
      case "transcription.completed":
        this.emit("transcription", { kind: "final", text: msg.text || msg.transcript || "" });
        break;

      // Response text (if model responds with text)
      case "response.audio_transcript.delta":
        this.emit("transcription", { kind: "partial", text: msg.delta || "" });
        break;
      case "response.audio_transcript.done":
        this.emit("transcription", { kind: "final", text: msg.transcript || "" });
        break;

      case "error":
        console.error("[voxtral] API error:", msg.error || msg);
        this.emit("error", new Error(JSON.stringify(msg.error || msg)));
        break;

      case "session.created":
      case "session.updated":
        console.log("[voxtral]", msg.type);
        break;

      default:
        // Log unknown types for debugging
        break;
    }
  }

  sendAudio(base64Audio: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.send({
      type: "input_audio_buffer.append",
      audio: base64Audio,
    });
  }

  commitAudio(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.send({ type: "input_audio_buffer.commit" });
  }

  private send(msg: any): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  close(): void {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}
