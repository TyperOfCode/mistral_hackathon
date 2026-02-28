# VibeVision

**Code with just your Ray-Bans.** A merged output visualizes how this could look on AR glasses.

---

## Vision

The user wears Meta Ray-Ban smart glasses and codes entirely through voice. They speak natural language commands ("build me a hiking navigation app"), and an AI orchestrator decomposes the request, spawns multiple Mistral Vibe coding agents, and streams their terminal output onto a Pip-Boy-style HUD overlaid on the live camera feed from the glasses. The result looks and feels like coding through AR glasses.

---

## Architecture Overview

```
Meta Ray-Bans
  ├── Camera → Android App → MJPEG frames over WebSocket → Node.js Server → WebSocket → Browser Canvas
  └── Mic Audio → Android App → Deepgram (real-time STT) → transcription → Node.js Server → Orchestrator Agent
                                                                                              ├── spawnVibeAgent(task)
                                                                                              └── switchActiveAgent(id)
                                                                                                    ↓
                                                                                              Mistral Vibe CLI (subprocesses)
                                                                                                    ↓
                                                                                              stdout captured → WebSocket → Browser HUD
```

---

## Components

### 1. Android App (Kotlin)

**Purpose:** Bridge between Meta Ray-Ban glasses and the server.

**Inspired by:** [meta-lens-ai](https://github.com/przemek-nowicki/meta-lens-ai) (reference only — built from scratch)

**Responsibilities:**
- Connect to Meta Ray-Ban glasses via Meta Wearables SDK (requires Developer Mode enabled in Meta AI app)
- Capture camera frames from glasses
- Encode frames as MJPEG (~10fps, low resolution) and relay via WebSocket to the Node.js server
- Capture microphone audio from glasses
- Stream raw audio to Deepgram WebSocket for real-time speech-to-text
- Relay transcriptions to the Node.js server via WebSocket

**Tech:** Kotlin, Meta Wearables SDK, Android 12+

**Notes:**
- Audio routing decision (Android → Deepgram direct vs Android → Server → Deepgram) is TBD — pick whichever is simpler to implement
- Requires Bluetooth connection between phone and glasses
- Battery optimization must be set to "No restrictions" to prevent Bluetooth disconnection

---

### 2. Node.js Server (Next.js)

**Purpose:** Central orchestration hub. Handles video relay, agent management, and serves the frontend.

**Tech:** Next.js, Vercel AI SDK, WebSocket (via `ws` or Next.js API routes)

**Responsibilities:**

#### Video Relay
- Accept MJPEG frames from Android app via WebSocket
- Pure passthrough — no processing, no storage
- Forward frames to connected browser clients via the same multiplexed WebSocket

#### Orchestrator Agent (Vercel AI SDK)
- Receives transcribed text from the Android app (via Deepgram)
- Uses Vercel AI SDK with tool calling to interpret voice commands
- Mistral model as the LLM for the orchestrator
- AI-driven task decomposition: breaks user requests into sub-tasks and assigns to Vibe agents
- The orchestrator only needs to be smart enough to decompose into tasks — the Vibe agents handle the actual complexity

**Orchestrator Tools (minimal set):**
- `spawnVibeAgent(task)` — spawn a new Mistral Vibe CLI subprocess with a given task prompt
- `switchActiveAgent(id)` — change which agent's terminal output is displayed on the HUD

Additional tools can be added as needed, but start with these two.

#### Vibe Agent Management
- Spawn Mistral Vibe as child processes (`child_process.spawn`)
- Each agent gets a task prompt piped to stdin
- Capture stdout in real-time and stream to the browser via WebSocket
- All agents work in a shared project directory (enables collaboration on the same codebase)
- Track agent status: running, completed, errored
- On "stop" / "cancel" voice command: SIGKILL the subprocess immediately. No resume — user spawns a new agent if needed.
- Orchestrator proactively reports errors to the user via HUD text messages

#### WebSocket Protocol
- Single multiplexed WebSocket connection to the browser
- Message types distinguished by a type header:
  - `video_frame` — MJPEG frame data
  - `agent_output` — terminal output line(s) from a specific agent (includes agent ID)
  - `agent_status` — status update for an agent (spawned, running, completed, errored)
  - `orchestrator_message` — text message from orchestrator to display on HUD
  - `hud_command` — UI control command (from voice: "scroll up", "hide status", etc.)

---

### 3. Mistral Vibe Agents (CLI Subprocesses)

**What they are:** Instances of the Mistral Vibe CLI (`vibe`) running as subprocesses.

**Configuration (per-agent):**
- Uses `config.toml` for model selection (`devstral-2`)
- Custom system prompts can be set via `~/.vibe/prompts/`
- Custom agent configurations via `~/.vibe/agents/`
- Working directory set via `--workdir` flag to the shared project directory

**Key Vibe CLI Reference:**
- Config location: `./.vibe/config.toml` or `~/.vibe/config.toml`
- API key: `MISTRAL_API_KEY` env var or `~/.vibe/.env`
- Resume sessions: `vibe --continue` or `vibe --resume SESSION_ID`
- Agent configs: `~/.vibe/agents/<name>.toml`
- Tool permissions configurable: `[tools.bash] permission = "always"`

**Integration:**
- Spawned via `child_process.spawn('vibe', ['--workdir', projectDir, '--agent', agentConfig])`
- Initial task prompt sent via stdin
- stdout captured line-by-line and forwarded to browser via WebSocket
- Each agent assigned a unique ID for tracking and switching

---

### 4. Frontend (Next.js + Canvas)

**Purpose:** Display the Pip-Boy HUD overlaid on the live camera feed.

**Tech:** Next.js, HTML5 Canvas, WebSocket client

#### Camera Feed Layer (Canvas base)
- Receives MJPEG frames from the server via WebSocket
- Draws each frame as the canvas background
- Webcam fallback: if no Android connection, use laptop webcam (`getUserMedia`) as the video source for development/testing

#### HUD Overlay (Canvas rendered)

**Aesthetic: Full Pip-Boy**
- Green monochrome palette (`#00FF00` primary on black background)
- CRT scanline effect (horizontal lines at ~2px intervals, semi-transparent)
- Phosphor glow effect (text/element bloom via shadow blur)
- Screen curvature (subtle barrel distortion or vignette darkening at edges)
- Amber accent text for secondary info
- Monospace font throughout (e.g., `VT323`, `Press Start 2P`, or `Share Tech Mono`)
- Retro UI elements: bordered panels, blinking cursors, pixel-style icons

**HUD Elements:**

1. **Active Agent Terminal** (main panel)
   - Shows the last ~15-20 lines of the active Vibe agent's stdout
   - Auto-scrolls as new output arrives
   - Green monospace text on dark background
   - Blinking cursor at bottom

2. **Agent Status Icons** (corner/edge of HUD)
   - Small retro-styled icons for each spawned agent
   - Pulsing status color: green = running, amber = thinking/idle, red = error
   - Expandable on voice command ("show me agent 2") — expands to show that agent's terminal
   - Collapsed by default to minimize clutter

3. **Orchestrator Messages** (top or bottom bar)
   - Text messages from the orchestrator displayed temporarily
   - Examples: "Spawning frontend agent...", "Agent 2 encountered an error: missing module", "Task complete"
   - Fade in/out with retro text animation

4. **Voice Input Indicator**
   - Visual indicator showing that voice is being captured/transcribed
   - Animated waveform or pulsing dot in Pip-Boy style

#### HUD Navigation (Voice-Controlled)
- "Show me agent [N]" — switches active terminal to agent N
- "Scroll up / scroll down" — scrolls terminal output
- "Hide HUD / Show HUD" — toggles HUD visibility
- "Status" — briefly shows all agent statuses expanded
- Additional commands TBD as needed

---

### 5. Speech-to-Text (Deepgram)

**Purpose:** Real-time streaming transcription of voice from Ray-Ban mic.

**Integration:**
- WebSocket-based streaming API
- Low latency (~300ms)
- Supports interim results (partial transcriptions as user speaks)
- Continuous listening — no push-to-talk, no wake word
- End-of-utterance detection handled by Deepgram's built-in VAD (voice activity detection)

**Flow:**
1. Android app captures mic audio from Ray-Bans
2. Raw audio streamed to Deepgram WebSocket (routing TBD — direct from Android or via server)
3. Deepgram returns transcriptions in real-time
4. Final transcriptions sent to orchestrator agent as user messages

---

## Data Flow (End-to-End)

```
1. User speaks: "Build me a hiking navigation app"
2. Ray-Ban mic → Android app → Deepgram STT → "Build me a hiking navigation app"
3. Transcription → Node.js server → Orchestrator Agent (Vercel AI SDK + Mistral)
4. Orchestrator decomposes: "Create a React hiking app with trail mapping and GPS navigation"
5. Orchestrator calls tool: spawnVibeAgent({ task: "Build a React hiking navigation app with trail mapping, GPS tracking, and route planning", workdir: "/tmp/projects/hiking-app" })
6. Node.js spawns: `vibe --workdir /tmp/projects/hiking-app`
7. Vibe agent starts coding → stdout captured line-by-line
8. stdout lines → WebSocket → Browser → Canvas HUD terminal panel
9. Meanwhile: Ray-Ban camera → Android → MJPEG frames → Node.js → WebSocket → Canvas background

User sees: Live camera feed with a Pip-Boy terminal overlay showing Vibe coding in real-time.

10. User speaks: "Also build me a weather widget"
11. Orchestrator spawns a second Vibe agent in the same project directory
12. Agent 1 icon pulses green (still running), Agent 2 icon appears and pulses green
13. User speaks: "Show me agent 2"
14. HUD switches active terminal to Agent 2's output
```

---

## Development & Testing

### Webcam Fallback Mode
- When Ray-Bans + Android are not connected, the frontend falls back to laptop webcam
- Uses `navigator.mediaDevices.getUserMedia({ video: true })` to capture webcam
- Microphone also falls back to laptop mic
- Deepgram connection can be made directly from the browser in this mode
- The HUD should look and behave identically regardless of input source

### No Persistence
- Each session starts fresh — no saved agent state, no session history
- Generated code persists on disk (in the shared project directory) but HUD/agent state does not
- No app preview is needed yet — the demo focuses on the coding process, not the built result

---

## Tech Stack Summary

| Component | Technology |
|---|---|
| Smart Glasses | Meta Ray-Ban |
| Mobile App | Kotlin, Meta Wearables SDK, Android 12+ |
| Server | Next.js (Node.js) |
| Agent Orchestration | Vercel AI SDK with Mistral model |
| Coding Agents | Mistral Vibe CLI (Devstral-2) |
| Speech-to-Text | Deepgram (WebSocket streaming) |
| Frontend Rendering | HTML5 Canvas |
| Transport | WebSocket (single multiplexed connection) |
| HUD Design | Pip-Boy / Fallout aesthetic (green monochrome, CRT effects) |

---

## Open Questions

- **Deepgram audio routing:** Android → Deepgram direct, or Android → Server → Deepgram? Pick whichever is simpler.
- **Demo scenario:** What specific app/task to showcase during the demo (TBD).
- **Vibe stdin interaction:** Need to verify that Mistral Vibe accepts task prompts via stdin in non-interactive mode, or if it needs a different approach (e.g., `--prompt` flag or initial message piping).
- **Vibe multi-agent file conflicts:** Multiple agents in a shared project dir could write to the same files. May need the orchestrator to assign non-overlapping file scopes.
