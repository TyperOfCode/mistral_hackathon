# Merge: Glasses Streaming + Orchestrator/Agent System

## Purpose & Impact
- **Why:** Two parallel implementation streams need to be unified into a single cohesive system
- **Who:** The full team — enables the end-to-end demo where voice commands through Ray-Bans trigger Vibe coding agents displayed on a HUD
- **Success:** A single unified app where glasses video streams as the background, voice goes through Voxtral STT, orchestrator spawns Vibe agents, and everything renders on the Pip-Boy HUD

---

## Current State Analysis

### Stream A: Glasses Streaming (Your work)
**Commits:** `36797fa` → `5a6e586`

Built a complete **video relay pipeline**:
```
Ray-Ban Glasses → Android App (Kotlin) → WebSocket → Relay Server (port 8080) → Browser Viewer
```

**Key components:**
- `server/index.js` — Standalone WebSocket relay server (port 8080). Sender/viewer role handshake, binary JPEG frame relay, backpressure handling
- `frontend/index.html` — Simple standalone stream viewer. Connects to relay server as "viewer", renders MJPEG frames to `<img>` tag
- `android/` — Full Kotlin app with Meta Wearables SDK. Captures video at 24fps, YUV→JPEG conversion, streams via OkHttp WebSocket

### Stream B: Orchestrator + Agent System (Teammate's work)
**Commits:** `b3baa2b` → `bfb016a`

Built a complete **voice-controlled AI coding assistant**:
```
Browser (mic) → Voxtral STT → Wake word "misty" → Orchestrator (Mistral LLM) → Vibe ACP Agents
                                                                                      ↓
Browser ← WebSocket ← io_lines/images/transcriptions ← stdout capture ←──────────────┘
```

**Key components:**
- `prototype/server.ts` — HTTP + WebSocket server (port 3000). Serves static files from `public/`, handles `/ws` WebSocket path
- `prototype/lib/ws-handler.ts` — WebSocket handler. Wake word detection, routes audio to Voxtral, text to orchestrator, snapshot plumbing
- `prototype/lib/orchestrator.ts` — Mistral LLM orchestrator with tools: spawnAgent, messageAgent, respondToUser, displayImage, takeSnapshot
- `prototype/lib/acp-client.ts` — JSON-RPC client for `vibe-acp` CLI subprocesses
- `prototype/lib/voxtral-client.ts` — Mistral Voxtral STT (realtime transcription)
- `prototype/lib/ws-protocol.ts` — Message type definitions
- `prototype/lib/message-queue.ts` — Event-driven FIFO queue
- `prototype/lib/logger.ts` — JSONL session logger
- `prototype/lib/silence-detector.ts` — Text buffering with silence detection
- `prototype/public/index.html` — Browser HUD with webcam background, mic/wake indicators, IO panel
- `prototype/public/app.js` — Client-side: audio capture, WebSocket, transcription display, snapshot capture
- `prototype/public/styles.css` — HUD styling (dark, monospace, color-coded sources)
- `sandbox/store/` — Demo ecommerce Next.js app (agent demo target)
- `vibe-home/` — Vibe agent configuration and skills

---

## Architecture Diagram: Current (Two Separate Systems)

```
┌─────────────────────────────────────────────────────────────────────────────┐
│                          SYSTEM A (Glasses Streaming)                       │
│                                                                             │
│  ┌─────────────┐     ┌─────────────────┐     ┌────────────────────────┐    │
│  │  Ray-Ban     │ WS  │  Relay Server   │ WS  │  frontend/index.html   │    │
│  │  Glasses     │────▶│  server/        │────▶│  (standalone viewer)   │    │
│  │  + Android   │     │  index.js       │     │  Just renders frames   │    │
│  │  App         │     │  :8080          │     │                        │    │
│  └─────────────┘     └─────────────────┘     └────────────────────────┘    │
└─────────────────────────────────────────────────────────────────────────────┘

┌─────────────────────────────────────────────────────────────────────────────┐
│                     SYSTEM B (Voice + Orchestrator + Agents)                 │
│                                                                             │
│  ┌───────────────┐   ┌──────────────────────────────────────────────┐       │
│  │  Browser      │   │  prototype/server.ts (:3000)                 │       │
│  │  public/      │◀─▶│                                              │       │
│  │  index.html   │WS │  ┌──────────────┐  ┌─────────────────────┐  │       │
│  │  app.js       │   │  │ ws-handler   │  │ orchestrator.ts     │  │       │
│  │  styles.css   │   │  │ wake word    │──│ Mistral LLM         │  │       │
│  │               │   │  │ audio→voxtral│  │ tools: spawn/msg/   │  │       │
│  │  Features:    │   │  └──────────────┘  │   respond/image/snap│  │       │
│  │  - Webcam bg  │   │                    └──────────┬──────────┘  │       │
│  │  - Mic capture│   │                               │             │       │
│  │  - IO panel   │   │  ┌──────────────┐  ┌──────────▼──────────┐  │       │
│  │  - Wake state │   │  │ voxtral-     │  │ acp-client.ts       │  │       │
│  │  - Snapshots  │   │  │ client.ts    │  │ (vibe-acp processes)│  │       │
│  │               │   │  │ (Mistral STT)│  └─────────────────────┘  │       │
│  └───────────────┘   │  └──────────────┘                           │       │
│                      └──────────────────────────────────────────────┘       │
└─────────────────────────────────────────────────────────────────────────────┘
```

---

## Architecture Diagram: Target (Unified System)

```
┌─────────────────────────────────────────────────────────────────────────────────┐
│                              UNIFIED VIBEVISION                                  │
│                                                                                  │
│  ┌─────────────┐                                                                 │
│  │  Ray-Ban     │  WS (binary JPEG frames)                                       │
│  │  Glasses     │──────────────────────────┐                                     │
│  │  + Android   │                          │                                     │
│  │  App         │                          ▼                                     │
│  └─────────────┘              ┌────────────────────────────────────────┐         │
│                               │  prototype/server.ts (:3000)           │         │
│                               │                                        │         │
│                               │  ┌─────────────────────────────┐       │         │
│                               │  │ ws-handler.ts (UPDATED)     │       │         │
│                               │  │                             │       │         │
│                               │  │ EXISTING:                   │       │         │
│                               │  │  - audio_data → voxtral     │       │         │
│                               │  │  - send_text → orchestrator │       │         │
│                               │  │  - snapshot_data → resolve  │       │         │
│                               │  │  - wake word detection      │       │         │
│                               │  │                             │       │         │
│                               │  │ NEW:                        │       │         │
│                               │  │  - video_frame (binary)     │       │         │
│                               │  │    → relay to all browser   │       │         │
│                               │  │      clients                │       │         │
│                               │  │  - glasses_audio (binary)   │       │         │
│                               │  │    → voxtral (future)       │       │         │
│                               │  └──────────────┬──────────────┘       │         │
│                               │                 │                      │         │
│                               │  ┌──────────────▼──────────────┐       │         │
│                               │  │ orchestrator.ts (UNCHANGED) │       │         │
│                               │  │ voxtral-client.ts (UNCH.)   │       │         │
│                               │  │ acp-client.ts (UNCHANGED)   │       │         │
│                               │  └─────────────────────────────┘       │         │
│                               └───────────────────┬────────────────────┘         │
│                                                   │ WS (JSON + binary)           │
│                                                   ▼                              │
│                               ┌────────────────────────────────────────┐         │
│                               │  Browser (public/) — UPDATED          │         │
│                               │                                        │         │
│                               │  ┌───────────────────────────────┐     │         │
│                               │  │ Video Layer (Canvas/img)      │     │         │
│                               │  │  Source priority:              │     │         │
│                               │  │  1. Glasses frames (WS binary) │     │         │
│                               │  │  2. Webcam fallback (getUserMedia)│  │         │
│                               │  └───────────────────────────────┘     │         │
│                               │  ┌───────────────────────────────┐     │         │
│                               │  │ HUD Overlay (existing)        │     │         │
│                               │  │  - IO panel (agent output)    │     │         │
│                               │  │  - Mic indicator              │     │         │
│                               │  │  - Wake state indicator       │     │         │
│                               │  │  - Error display              │     │         │
│                               │  │  + Connection source badge    │     │         │
│                               │  └───────────────────────────────┘     │         │
│                               └────────────────────────────────────────┘         │
└─────────────────────────────────────────────────────────────────────────────────┘
```

---

## Key Merge Decision: What Happens to `server/index.js`?

The standalone relay server (`server/index.js` on port 8080) and the prototype server (`prototype/server.ts` on port 3000) serve overlapping purposes. The merge strategy:

**Absorb relay logic INTO `prototype/server.ts`** — the prototype server becomes the single server.

Rationale:
- One server simplifies deployment and the Android app config
- The relay logic is simple (~100 lines) and can be added to ws-handler.ts
- The browser already connects to prototype's WebSocket — adding binary frame handling there is clean
- The standalone relay server becomes redundant

The Android app just needs its WebSocket URL changed from `:8080` to `:3000/ws` (and send role handshake differently).

---

## Data Flow Diagram: Merged System

```
┌──────────────────────────────────────────────────────────────────────────┐
│                           END-TO-END FLOW                                │
│                                                                          │
│  ┌──────────┐                  ┌──────────────────────────────┐          │
│  │ Ray-Ban  │  binary JPEG     │  prototype/server.ts         │          │
│  │ Glasses  │─────────────────▶│                              │          │
│  │ + Android│                  │  ws-handler.ts:              │          │
│  └──────────┘                  │   ├─ binary msg? → relay     │──binary──│──▶ Browser
│                                │   │   to all browser clients │          │   (frames)
│  ┌──────────┐  audio (base64)  │   │                          │          │
│  │ Browser  │─────────────────▶│   ├─ audio_data? → voxtral   │          │
│  │  Mic     │                  │   │                          │          │
│  └──────────┘                  │   ├─ send_text? → wake word  │          │
│                                │   │   check → orchestrator   │          │
│                                │   │                          │          │
│                                │   └─ snapshot_data? →        │          │
│                                │       resolve pending        │          │
│                                │                              │          │
│                                │  voxtral-client.ts:          │          │
│                                │   └─ transcription → ws-     │──JSON───│──▶ Browser
│                                │       handler → wake word    │          │   (io_lines,
│                                │       → orchestrator         │          │    transcriptions,
│                                │                              │          │    images, etc.)
│                                │  orchestrator.ts:            │          │
│                                │   └─ tool calls:             │          │
│                                │       ├─ spawnAgent →        │          │
│                                │       │   acp-client.ts      │          │
│                                │       ├─ messageAgent        │          │
│                                │       ├─ respondToUser       │          │
│                                │       ├─ displayImage        │          │
│                                │       └─ takeSnapshot        │          │
│                                └──────────────────────────────┘          │
│                                                                          │
│  ┌──────────────────────────────────────────────────────────────┐        │
│  │  Browser (public/)                                           │        │
│  │                                                              │        │
│  │  ┌─────────────────────────────────────────┐                 │        │
│  │  │ Background: Glasses frames OR webcam    │                 │        │
│  │  │                                         │                 │        │
│  │  │  ┌─────────────────────────────────┐    │                 │        │
│  │  │  │ HUD Overlay                     │    │                 │        │
│  │  │  │  ┌── IO Panel ─────────────┐    │    │                 │        │
│  │  │  │  │ [system] Spawned agent  │    │    │                 │        │
│  │  │  │  │ [agent:fe] Building...  │    │    │                 │        │
│  │  │  │  │ [misty] Got it, working │    │    │                 │        │
│  │  │  │  └─────────────────────────┘    │    │                 │        │
│  │  │  │  [MIC ●]  [MISTY ●]  [📡 SRC]  │    │                 │        │
│  │  │  └─────────────────────────────────┘    │                 │        │
│  │  └─────────────────────────────────────────┘                 │        │
│  └──────────────────────────────────────────────────────────────┘        │
└──────────────────────────────────────────────────────────────────────────┘
```

---

## WebSocket Protocol: Merged

```
                    Single WS connection: ws://server:3000/ws

BROWSER → SERVER (ClientMsg):
  { type: "audio_data",    audio: "<base64 PCM>" }     — mic audio
  { type: "send_text",     text: "..." }                — typed/buffered text
  { type: "snapshot_data", id: "...", data: "<b64>" }   — webcam snapshot response
  { type: "register",     role: "viewer" }              — NEW: identify as glasses viewer

ANDROID → SERVER (WS connection to /ws):
  First message: { role: "sender" }                     — identifies as glasses sender
  Subsequent:    binary JPEG frames                     — video frames

SERVER → BROWSER (ServerMsg):
  { type: "transcription", kind, text }                 — STT output
  { type: "io_line",       source, text }               — agent/system/misty output
  { type: "display_image", url, alt }                   — show image
  { type: "request_snapshot", id }                      — capture webcam
  { type: "wake_state",   awake }                       — wake word state
  { type: "error",        text }                        — error
  binary data                                           — NEW: JPEG frame from glasses
```

---

## Implementation Units

### Unit 1: Add Video Frame Relay to `ws-handler.ts`
**Changes:**
- `prototype/lib/ws-handler.ts` — Handle binary WebSocket messages (JPEG frames from Android) and relay to all connected browser clients
- `prototype/server.ts` — Track multiple WS connections (need a connection set for broadcast). Currently handles single connection in `handleConnection` — need to add a global viewer set for frame relay

**Details:**
- When a WS message is binary → it's a video frame from Android sender
- Need to distinguish Android (sender) from Browser (viewer) connections
- Adopt the sender/viewer handshake from `server/index.js` but integrate into existing text message handling
- Add backpressure logic from relay server (bufferedAmount check, MAX_BUFFER)
- Relay binary frames to all browser connections

**Self-Verification:** Log shows binary frames being relayed when test-sender.js or Android connects
**Human QA:** Connect Android app to `:3000/ws`, verify frames appear
**Confidence Ceiling:** 90%

### Unit 2: Update Browser Client to Receive & Render Glasses Frames
**Changes:**
- `prototype/public/app.js` — Handle binary WS messages as JPEG frames, display on video/canvas background, fall back to webcam when no frames arrive
- `prototype/public/index.html` — Add `<img>` element for glasses frames (hidden by default, shown when frames arrive)

**Details:**
- Currently `ws.onmessage` only handles JSON messages — add binary frame handling
- When binary data arrives: create blob URL, render to background img/canvas
- Use same rAF-batched approach from `frontend/index.html` viewer
- Webcam remains as fallback: if no glasses frames for N seconds, show webcam
- Add a small "source" indicator showing whether feed is from glasses or webcam

**Self-Verification:** Open browser, send test frames, verify background updates
**Human QA:** Stream from glasses, verify live feed behind HUD overlay
**Confidence Ceiling:** 85%

### Unit 3: Update Android App WebSocket Target
**Changes:**
- `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt` — Change default WebSocket URL and handshake protocol
- `android/app/src/main/java/com/vibevision/app/ui/screens/HomeScreen.kt` — Update default server URL in UI

**Details:**
- Currently connects to `ws://localhost:8080` and sends `{ role: "sender" }` handshake
- Update to connect to `ws://<server>:3000/ws`
- Keep the `{ role: "sender" }` handshake — the server will use this to identify Android senders
- The URL is already configurable via the UI text field, so this is mainly a default change

**Self-Verification:** Build the Android app, verify it connects to new endpoint
**Human QA:** Run Android app pointed at prototype server, verify frames arrive
**Confidence Ceiling:** 95%

### Unit 4: Deprecate Standalone Relay Server
**Changes:**
- `server/index.js` — Add deprecation comment pointing to prototype server
- `frontend/index.html` — Add deprecation comment

**Details:**
- Don't delete yet — keep as reference and fallback during development
- Add a comment at top of both files explaining they're superseded
- The relay logic is now in `prototype/lib/ws-handler.ts`

**Self-Verification:** N/A (just comments)
**Human QA:** Verify prototype server handles everything relay server did
**Confidence Ceiling:** 100%

---

## Verification Plan

### Agent Self-Verification
- Binary frame relay logging visible in server console
- Browser console shows frame count increasing
- No regression in existing voice/orchestrator/agent flow (io_lines still work)

### Human QA Checklist
- [ ] Start prototype server (`cd prototype && npm run dev`)
- [ ] Open browser to `http://localhost:3000` — see webcam background + HUD
- [ ] Say "misty, build me a hello world app" — verify voice flow still works
- [ ] Connect Android app (or run test-sender) to `ws://localhost:3000/ws`
- [ ] Verify glasses video replaces webcam as background
- [ ] Verify HUD overlay (IO panel, mic indicator, wake state) renders on top of glasses feed
- [ ] Disconnect Android — verify webcam fallback re-activates
- [ ] Verify agent spawning + output display still works during glasses streaming

---

## Out of Scope (Deferred)
- Pip-Boy green CRT aesthetic (visual polish — separate task)
- Android audio routing through server (currently browser mic only)
- Agent status icons / multi-agent switching UI
- HUD voice navigation commands ("show me agent 2", "scroll up")
- Glasses audio → Voxtral (Android mic → server → STT pipeline)
- TTS (text-to-speech) integration

## Spec Changelog
- 01-03-2026: Initial spec from codebase analysis of both implementation streams
