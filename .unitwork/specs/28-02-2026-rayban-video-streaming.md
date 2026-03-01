# Ray-Ban Video Streaming Pipeline

## Linear Ticket
- **Ticket ID:** None
- **URL:** N/A

## Purpose & Impact
- Stream live video from Meta Ray-Ban smart glasses to a web browser via an Android companion app and a WebSocket relay server
- Enables the foundation for the VibeVision AR coding HUD — this is the video transport layer
- Success: open `localhost:3000` in a browser and see a live camera feed from the Ray-Bans

## Requirements

### Functional Requirements
- [ ] FR1: Android app connects to Meta Ray-Ban glasses via Meta Wearables SDK
- [ ] FR2: Android app captures video frames from glasses camera at ~10-24fps
- [ ] FR3: Android app encodes frames as JPEG and sends over WebSocket to server
- [ ] FR4: Node.js server accepts WebSocket connections from Android app
- [ ] FR5: Node.js server relays JPEG frames to all connected browser clients
- [ ] FR6: Browser frontend displays live MJPEG stream from server
- [ ] FR7: Android app has a minimal UI with Start/Stop streaming controls and connection status

### Non-Functional Requirements
- [ ] NFR1: Low latency — frames should appear in browser within ~200ms of capture
- [ ] NFR2: No frame storage — pure passthrough relay on server
- [ ] NFR3: Graceful handling of disconnections on all sides

### Out of Scope
- Audio streaming (deferred to next iteration)
- HUD overlay / Pip-Boy styling (separate feature)
- Deepgram STT integration
- Orchestrator agent / Vibe agents
- YouTube/Twitch streaming
- Webcam fallback mode (frontend-only concern, later)

## Technical Approach

### Architecture
```
Ray-Ban Glasses → (Bluetooth/SDK) → Android App → (WebSocket JPEG frames) → Node.js Server → (WebSocket) → Browser
```

### Key Decisions
1. **WebSocket protocol**: Android sends binary JPEG frames with a simple JSON header message type system
2. **Frame format**: I420 from SDK → NV21 → JPEG (quality 50, resolution determined by SDK's `VideoQuality.MEDIUM` enum ~640x480) — same pattern as meta-lens-ai reference
3. **Server**: Pure relay, no processing. Node.js + `ws` library
4. **Frontend**: Single `index.html` file, no build step. Receives binary JPEG, renders to `<img>` via blob URL

### Message Protocol (WebSocket)
Android → Server:
- Binary message: raw JPEG frame bytes

Server → Browser:
- Binary message: raw JPEG frame bytes (passthrough)

### Meta Wearables SDK Setup
- SDK: `com.meta.wearable:mwdat-core:0.3.0` + `com.meta.wearable:mwdat-camera:0.3.0`
- Source: GitHub Packages (`https://maven.pkg.github.com/facebook/meta-wearables-dat-android`)
- Requires: `GITHUB_TOKEN` with `read:packages` scope in `local.properties` or env var
- Application ID: `0` (developer mode)
- Developer Mode must be enabled in Meta AI app on phone

### Dependencies
- **Android**: Kotlin 2.0, Compose, Meta Wearables SDK 0.3.0, OkHttp (for WebSocket client)
- **Server**: Node.js, `ws` package
- **Frontend**: Vanilla HTML/JS (no dependencies)

## Implementation Units

### Unit 1: Node.js WebSocket relay server
- **Changes:**
  - `server/package.json` — Node project with `ws` dependency
  - `server/index.js` — WebSocket server on port 8080
    - Accept connections from Android (sender) and browsers (viewers)
    - First message from a client is JSON `{"role":"sender"}` or `{"role":"viewer"}`
    - Binary messages from senders are broadcast to all viewers
    - Log connection/disconnection events
- **Self-Verification:** Run server, connect two WebSocket clients via `wscat`: one as sender (send binary), one as viewer (receive binary)
- **Human QA:**
  - [ ] `npm install && node index.js` starts without errors
  - [ ] Can connect with `wscat -c ws://localhost:8080`
- **Confidence Ceiling:** 95%

### Unit 2: Browser frontend viewer
- **Changes:**
  - `frontend/index.html` — Single HTML file
    - Connects to `ws://localhost:8080`, sends `{"role":"viewer"}`
    - On binary message: create blob URL, set as `<img>` src
    - Shows connection status (connected/disconnected)
    - Cleans up old blob URLs to prevent memory leaks
- **Self-Verification:** Open in browser, verify WebSocket connects. Use server + a test script to send a sample JPEG and confirm it renders
- **Human QA:**
  - [ ] Open `frontend/index.html` in browser (or serve via simple HTTP server)
  - [ ] Status shows "Connected"
  - [ ] When server relays a frame, image appears
- **Confidence Ceiling:** 95%

### Unit 3: Android project scaffolding
- **Changes:**
  - `android/` directory — Full Android project structure
    - `settings.gradle.kts` — project name, GitHub Packages repo for Meta SDK
    - `build.gradle.kts` (project-level) — plugin declarations
    - `app/build.gradle.kts` — dependencies (Compose, Meta SDK, OkHttp), minSdk 31
    - `gradle/libs.versions.toml` — version catalog
    - `app/src/main/AndroidManifest.xml` — permissions (BLUETOOTH, BLUETOOTH_CONNECT, INTERNET), developer mode meta-data
    - `app/src/main/java/.../VibeVisionApplication.kt` — Application class
    - `app/src/main/java/.../MainActivity.kt` — Permission checking, Wearables.initialize(), setContent
    - `app/src/main/java/.../ui/theme/Theme.kt` — Basic Material3 theme
    - `app/src/main/res/values/strings.xml` — App name, button labels
  - Based on reference meta-lens-ai project structure but stripped to essentials
- **Self-Verification:** Project compiles with `./gradlew assembleDebug` (requires Android SDK + GITHUB_TOKEN)
- **Human QA:**
  - [ ] Project opens in Android Studio without errors
  - [ ] `./gradlew assembleDebug` succeeds
  - [ ] App launches on device/emulator showing a basic screen
- **Confidence Ceiling:** 80% (depends on SDK access with GITHUB_TOKEN)

### Unit 4: Android wearables connection + streaming UI
- **Changes:**
  - `app/src/main/java/.../wearables/WearablesViewModel.kt` — Device discovery, connection state
  - `app/src/main/java/.../ui/screens/HomeScreen.kt` — Minimal UI:
    - Connection status indicator (glasses connected/disconnected)
    - Server URL text field (default: `ws://10.0.2.2:8080` for emulator, configurable for device)
    - "Start Streaming" / "Stop Streaming" button
    - Frame count display
    - Error display
- **Self-Verification:** Build succeeds, UI renders correctly
- **Human QA:**
  - [ ] App shows connection status
  - [ ] Server URL is editable
  - [ ] Start/Stop button toggles correctly
- **Confidence Ceiling:** 85%

### Unit 5: Android video capture + WebSocket streaming
- **Changes:**
  - `app/src/main/java/.../stream/StreamService.kt` — Core streaming logic:
    - Start Meta SDK stream session (`Wearables.startStreamSession()`)
    - Collect video frames from `session.videoStream`
    - Convert I420 → NV21 → JPEG (reuse meta-lens-ai pattern)
    - Connect to server via OkHttp WebSocket
    - Send `{"role":"sender"}` on connect
    - Send binary JPEG frames
    - Handle reconnection on disconnect
  - `app/src/main/java/.../stream/StreamViewModel.kt` — ViewModel wrapping StreamService
    - Exposes streaming state, frame count, errors
    - Start/stop streaming methods
  - Wire up HomeScreen to StreamViewModel
- **Self-Verification:** Build succeeds, can verify WebSocket connection to server via server logs
- **Human QA:**
  - [ ] With glasses connected and server running, tap "Start Streaming"
  - [ ] Server logs show sender connected
  - [ ] Browser shows live video feed from glasses
  - [ ] Frame counter increments
  - [ ] Tap "Stop Streaming" — server logs disconnect, browser stops updating
- **Confidence Ceiling:** 70% (depends on physical glasses + SDK behavior)

## Verification Plan

### Agent Self-Verification
- Units 1-2: Can be fully verified by the agent (start server, connect test clients)
- Unit 3: `./gradlew assembleDebug` compilation check
- Units 4-5: Compilation check only — full verification requires physical glasses

### Human QA Checklist
- [ ] Set up GITHUB_TOKEN with `read:packages` scope (needed for Meta SDK)
- [ ] Add token to `android/local.properties` as `github_token=ghp_...`
- [ ] Enable Developer Mode in Meta AI app on phone
- [ ] Pair Ray-Ban glasses with phone
- [ ] Start server: `cd server && npm install && node index.js`
- [ ] Open `frontend/index.html` in browser (or `npx serve frontend`)
- [ ] Install and launch Android app on phone
- [ ] Enter server URL (your computer's local IP, e.g., `ws://192.168.1.x:8080`)
- [ ] Tap "Start Streaming"
- [ ] Verify live video feed appears in browser
- [ ] Verify reasonable latency (<1 second)
- [ ] Tap "Stop Streaming" and verify clean disconnection

## Prerequisites / Setup Notes
1. **GitHub PAT**: Create at https://github.com/settings/tokens with `read:packages` scope
2. **Meta AI App**: Install on Android phone, enable Developer Mode in settings
3. **Android Studio**: Required for building the Kotlin app
4. **Node.js**: v18+ for the server

## Spec Changelog
- 28-02-2026: Initial spec from interview. Video-only first iteration. Node.js + ws server, single HTML frontend, Kotlin Android app based on meta-lens-ai reference patterns.
