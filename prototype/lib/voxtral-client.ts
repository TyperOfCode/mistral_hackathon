import { EventEmitter } from "events";
import {
  RealtimeTranscription,
  AudioEncoding,
  type RealtimeEvent,
} from "@mistralai/mistralai/extra/realtime";
import type { RealtimeConnection } from "@mistralai/mistralai/extra/realtime";

export interface VoxtralEvents {
  transcription: (data: { kind: "partial" | "final"; text: string }) => void;
  error: (err: Error) => void;
  close: () => void;
  open: () => void;
}

const MODEL = "voxtral-mini-transcribe-realtime-2602";

export class VoxtralClient extends EventEmitter {
  private apiKey: string;
  private connection: RealtimeConnection | null = null;
  private client: RealtimeTranscription;
  private intentionalClose = false;

  constructor(apiKey: string) {
    super();
    this.apiKey = apiKey;
    this.client = new RealtimeTranscription({ apiKey });
  }

  async connect(): Promise<void> {
    this.intentionalClose = false;
    try {
      this.connection = await this.client.connect(MODEL, {
        audioFormat: {
          encoding: AudioEncoding.PcmS16le,
          sampleRate: 16000,
        },
      });

      console.log("[voxtral] connected");
      this.emit("open");

      // Process events in background
      this.processEvents();
    } catch (err: any) {
      console.error("[voxtral] connection failed:", err.message);
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
      this.emit("close");
    }
  }

  private async processEvents(): Promise<void> {
    if (!this.connection) return;

    try {
      for await (const event of this.connection) {
        this.handleEvent(event);
      }
    } catch (err: any) {
      console.error("[voxtral] event loop error:", err.message);
      this.emit("error", err instanceof Error ? err : new Error(String(err)));
    } finally {
      console.log("[voxtral] disconnected");
      this.connection = null;
      if (!this.intentionalClose) {
        this.emit("close");
      }
    }
  }

  private handleEvent(event: RealtimeEvent): void {
    console.log("[voxtral] recv:", event.type);

    switch (event.type) {
      case "transcription.text.delta":
        this.emit("transcription", {
          kind: "partial",
          text: (event as any).text || "",
        });
        break;

      case "transcription.done":
        this.emit("transcription", {
          kind: "final",
          text: (event as any).text || "",
        });
        break;

      case "transcription.segment":
        this.emit("transcription", {
          kind: "partial",
          text: (event as any).text || "",
        });
        break;

      case "transcription.language":
        console.log("[voxtral] detected language:", (event as any).language);
        break;

      case "session.created":
      case "session.updated":
        console.log("[voxtral]", event.type);
        break;

      case "error": {
        const errMsg =
          typeof (event as any).error?.message === "string"
            ? (event as any).error.message
            : JSON.stringify((event as any).error);
        console.error("[voxtral] API error:", errMsg);
        this.emit("error", new Error(errMsg));
        break;
      }

      default:
        console.log("[voxtral] unhandled event:", event.type);
        break;
    }
  }

  sendAudio(base64Audio: string): void {
    if (!this.connection || this.connection.isClosed) return;
    const bytes = Uint8Array.from(Buffer.from(base64Audio, "base64"));
    this.connection.sendAudio(bytes).catch((err) => {
      console.error("[voxtral] sendAudio error:", err.message);
    });
  }

  close(): void {
    this.intentionalClose = true;
    if (this.connection) {
      this.connection.close().catch(() => {});
      this.connection = null;
    }
  }
}
