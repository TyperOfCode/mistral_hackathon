import { ElevenLabsClient } from "@elevenlabs/elevenlabs-js";
import { log } from "./logger.js";

const DEFAULT_VOICE_ID = "JBFqnCBsd6RMkjVDRZzb"; // "Rachel" preset
const DEFAULT_MODEL_ID = "eleven_multilingual_v2";

export class TtsClient {
  private client: ElevenLabsClient | null = null;
  private enabled: boolean;
  private voiceId: string;
  private modelId: string;
  private abortController: AbortController | null = null;

  constructor() {
    this.enabled = (process.env.TTS_ENABLED ?? "true").toLowerCase() !== "false";
    this.voiceId = process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;
    this.modelId = process.env.ELEVENLABS_MODEL_ID || DEFAULT_MODEL_ID;

    if (this.enabled) {
      const apiKey = process.env.ELEVENLABS_API_KEY;
      if (!apiKey) {
        console.warn("[tts] TTS_ENABLED=true but ELEVENLABS_API_KEY is not set. TTS disabled.");
        this.enabled = false;
        return;
      }
      this.client = new ElevenLabsClient({ apiKey });
      console.log(`[tts] initialized (voice=${this.voiceId}, model=${this.modelId})`);
    } else {
      console.log("[tts] disabled via TTS_ENABLED=false");
    }
  }

  /** Generate speech audio from text. Returns base64-encoded MP3, or null if disabled/error. */
  async speak(text: string): Promise<string | null> {
    if (!this.enabled || !this.client) return null;

    this.abortController = new AbortController();

    try {
      log("outflow", "TTS generating", { text, voiceId: this.voiceId });

      const audioStream = await this.client.textToSpeech.stream(this.voiceId, {
        text,
        modelId: this.modelId,
        outputFormat: "mp3_44100_128",
      });

      // Collect stream chunks into a single buffer
      const chunks: Buffer[] = [];
      for await (const chunk of audioStream) {
        if (this.abortController.signal.aborted) {
          log("outflow", "TTS aborted mid-stream");
          return null;
        }
        chunks.push(Buffer.from(chunk));
      }

      const fullBuffer = Buffer.concat(chunks);
      const base64 = fullBuffer.toString("base64");

      log("outflow", "TTS generated", { bytes: fullBuffer.length });
      return base64;
    } catch (err: any) {
      if (this.abortController.signal.aborted) {
        log("outflow", "TTS aborted");
        return null;
      }
      log("system", "TTS error", { error: err.message });
      console.error("[tts] error:", err.message);
      return null;
    } finally {
      this.abortController = null;
    }
  }

  /** Abort any in-flight TTS generation. */
  stop(): void {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
      log("outflow", "TTS stopped");
    }
  }

  get isEnabled(): boolean {
    return this.enabled;
  }
}
