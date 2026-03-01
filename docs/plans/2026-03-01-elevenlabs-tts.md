# ElevenLabs TTS Integration Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Make Misty speak responses aloud via ElevenLabs TTS, with a feature flag to disable it.

**Architecture:** Server calls ElevenLabs SDK to generate MP3 audio from `respondToUser` text. Audio is sent as base64 over WebSocket to the browser which plays it via an `<audio>` element. Wake word detection interrupts playback. Feature flag `TTS_ENABLED` (default `true`) gates all ElevenLabs API usage — when `false`, the SDK is never instantiated.

**Tech Stack:** `elevenlabs` npm SDK, WebSocket (existing), Web Audio / HTML5 Audio (browser)

---

### Task 1: Install ElevenLabs SDK

**Files:**
- Modify: `prototype/package.json`

**Step 1: Install the package**

Run: `cd /Users/pentest-duck/conductor/workspaces/mistral_hackathon/asuncion/prototype && npm install elevenlabs`

**Step 2: Verify installation**

Run: `cd /Users/pentest-duck/conductor/workspaces/mistral_hackathon/asuncion/prototype && node -e "require('elevenlabs'); console.log('OK')"`
Expected: `OK`

**Step 3: Commit**

```bash
git add prototype/package.json prototype/package-lock.json
git commit -m "chore: add elevenlabs SDK dependency"
```

---

### Task 2: Create TTS Client Module

**Files:**
- Create: `prototype/lib/tts-client.ts`

**Step 1: Create the TTS client**

Create `prototype/lib/tts-client.ts` with this implementation:

```typescript
import { ElevenLabsClient } from "elevenlabs";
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
```

**Step 2: Verify it compiles**

Run: `cd /Users/pentest-duck/conductor/workspaces/mistral_hackathon/asuncion/prototype && npx tsc --noEmit lib/tts-client.ts`
Expected: No errors (or only project-wide pre-existing errors)

**Step 3: Commit**

```bash
git add prototype/lib/tts-client.ts
git commit -m "feat: add TtsClient module wrapping ElevenLabs SDK"
```

---

### Task 3: Add WebSocket Protocol Types for TTS

**Files:**
- Modify: `prototype/lib/ws-protocol.ts` (add `TtsAudioMsg` and `TtsStopMsg` to `ServerMsg`)

**Step 1: Add the new message types**

Add after `RequestSnapshotMsg` (line 52):

```typescript
export type TtsAudioMsg = {
  type: "tts_audio";
  audio: string;  // base64-encoded MP3
};

export type TtsStopMsg = {
  type: "tts_stop";
};
```

Then update the `ServerMsg` union (line 54-60) to include the new types:

```typescript
export type ServerMsg =
  | TranscriptionMsg
  | IoLineMsg
  | ErrorMsg
  | WakeStateMsg
  | DisplayImageMsg
  | RequestSnapshotMsg
  | TtsAudioMsg
  | TtsStopMsg;
```

**Step 2: Commit**

```bash
git add prototype/lib/ws-protocol.ts
git commit -m "feat: add tts_audio and tts_stop WebSocket message types"
```

---

### Task 4: Wire TTS into WebSocket Handler

**Files:**
- Modify: `prototype/lib/ws-handler.ts`

**Step 1: Import TtsClient and instantiate it**

Add import at top (after line 5):
```typescript
import { TtsClient } from "./tts-client.js";
```

Inside `handleConnection`, after the `queue` creation (line 16), create the TTS client:
```typescript
const tts = new TtsClient();
```

**Step 2: Wire the `onText` callback to TTS**

Replace the `onText` callback (lines 95-97) with:

```typescript
onText: async (text) => {
  const audio = await tts.speak(text);
  if (audio) {
    send({ type: "tts_audio", audio });
  }
},
```

**Step 3: Stop TTS on wake word**

In the `setAwake` function (lines 31-36), when transitioning to awake, stop TTS and tell the browser to stop playback:

```typescript
function setAwake(awake: boolean): void {
  if (isAwake === awake) return;
  isAwake = awake;
  console.log(`[ws-handler] wake state: ${awake ? "AWAKE" : "ASLEEP"}`);
  send({ type: "wake_state", awake });
  if (awake) {
    tts.stop();
    send({ type: "tts_stop" });
  }
}
```

**Step 4: Close TTS on disconnect**

In the cleanup `ws.on("close", ...)` handler (line 176-180), add `tts.stop()`:

```typescript
ws.on("close", () => {
  console.log("[ws-handler] connection closed");
  tts.stop();
  voxtral.close();
  orchestrator.closeAll();
});
```

**Step 5: Commit**

```bash
git add prototype/lib/ws-handler.ts
git commit -m "feat: wire TTS client into WebSocket handler with wake-word interruption"
```

---

### Task 5: Add Browser-Side Audio Playback

**Files:**
- Modify: `prototype/public/app.js`

**Step 1: Add TTS playback state and handlers**

Add after `let unsentTexts = [];` (line 28):

```javascript
// TTS audio playback state
let currentAudio = null;
let ttsQueue = [];
let ttsPlaying = false;
```

Add the TTS handler functions before the `// --- Render IO lines ---` section (before line 237):

```javascript
// --- TTS Audio Playback ---
function handleTtsAudio(msg) {
  ttsQueue.push(msg.audio);
  if (!ttsPlaying) {
    playNextTts();
  }
}

function playNextTts() {
  if (ttsQueue.length === 0) {
    ttsPlaying = false;
    return;
  }
  ttsPlaying = true;
  const base64 = ttsQueue.shift();
  const blob = base64ToBlob(base64, "audio/mpeg");
  const url = URL.createObjectURL(blob);
  currentAudio = new Audio(url);
  currentAudio.onended = () => {
    URL.revokeObjectURL(url);
    currentAudio = null;
    playNextTts();
  };
  currentAudio.onerror = () => {
    URL.revokeObjectURL(url);
    currentAudio = null;
    playNextTts();
  };
  currentAudio.play().catch(() => {
    currentAudio = null;
    playNextTts();
  });
}

function handleTtsStop() {
  ttsQueue = [];
  if (currentAudio) {
    currentAudio.pause();
    currentAudio.src = "";
    currentAudio = null;
  }
  ttsPlaying = false;
}

function base64ToBlob(base64, mimeType) {
  const bytes = atob(base64);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    arr[i] = bytes.charCodeAt(i);
  }
  return new Blob([arr], { type: mimeType });
}
```

**Step 2: Register the handlers in `handleServerMessage`**

Add two cases to the switch in `handleServerMessage` (after the `wake_state` case, around line 160):

```javascript
case "tts_audio":
  handleTtsAudio(msg);
  break;
case "tts_stop":
  handleTtsStop();
  break;
```

**Step 3: Also stop TTS on wake (belt and suspenders)**

In the existing `handleWakeState` function (lines 166-168), add TTS stop when user wakes Misty:

```javascript
function handleWakeState(msg) {
  wakeIndicator.className = msg.awake ? "awake" : "asleep";
  if (msg.awake) {
    handleTtsStop();
  }
}
```

**Step 4: Commit**

```bash
git add prototype/public/app.js
git commit -m "feat: add browser-side TTS audio playback with queue and stop support"
```

---

### Task 6: Manual Smoke Test

**Step 1: Add env vars**

Ensure `.env.local` has:
```
ELEVENLABS_API_KEY=<your-key>
TTS_ENABLED=true
```
(Ask the user for the API key if not already set.)

**Step 2: Start the server**

Run: `cd /Users/pentest-duck/conductor/workspaces/mistral_hackathon/asuncion/prototype && npm run dev`

**Step 3: Test TTS works**

Open browser, say "Misty, hello" — verify:
- Text appears in IO panel
- Audio plays from speakers

**Step 4: Test feature flag**

Set `TTS_ENABLED=false` in `.env.local`, restart server. Verify:
- Console shows `[tts] disabled via TTS_ENABLED=false`
- No ElevenLabs calls happen
- Text still appears in IO panel

**Step 5: Test wake-word interruption**

Set `TTS_ENABLED=true`, trigger a long response, then say "Misty" mid-speech. Verify:
- Audio stops immediately
- New command is processed

**Step 6: Commit any tweaks, then final commit**

```bash
git add -A
git commit -m "feat: ElevenLabs TTS integration with feature flag and wake-word interruption"
```
