# DEMO URL: https://docs.google.com/document/d/16Ol0W-Igyb2olNfBNWXroVNseo4zvbd9hZKBeuDLL3A/edit?tab=t.0

# VibeVision

Voice-controlled AI coding assistant with live video streaming from Meta Ray-Ban smart glasses. Say "misty" to wake the assistant, give it a coding task, and watch Vibe agents build it in real-time — all rendered on a HUD overlay on top of your glasses feed.

```
Ray-Ban Glasses → Android App → WebSocket → Prototype Server (:3000) → Browser HUD
                                                    ↕
Browser Mic → Voxtral STT → Wake Word → Orchestrator (Mistral LLM) → Vibe Agents
```

## Prerequisites

- **Node.js** v18+
- **Mistral API key** ([get one here](https://console.mistral.ai/api-keys))
- **Android Studio** (only if building the Android app)
- **Meta Ray-Ban smart glasses** paired with your Android phone (optional — webcam fallback works without them)
- **Meta AI app** on phone with **Developer Mode enabled** (only for glasses)
- **GitHub PAT** with `read:packages` scope for Meta SDK ([create one here](https://github.com/settings/tokens))

## Setup

### 1. Prototype Server

```bash
cd prototype
npm install
```

Create `prototype/.env.local` with your Mistral API key:

```
MISTRAL_API_KEY=your-mistral-api-key-here
```

Optional: set a custom port (defaults to 3000):

```
PORT=3000
```

### 2. Android App (optional — only for glasses streaming)

Add your GitHub token and Android SDK path to `android/local.properties`:

```properties
sdk.dir=/Users/YOUR_USER/Library/Android/sdk
github_token=ghp_YOUR_TOKEN_HERE
```

Build:

```bash
cd android
./gradlew assembleDebug
```

If you don't have the Gradle wrapper, generate it first:

```bash
brew install gradle
cd android && gradle wrapper
```

## Running

### Start the server

```bash
cd prototype
npm run dev
```

You should see: `Misty server running at http://localhost:3000`

### Open the browser HUD

Open `http://localhost:3000` in Chrome. You'll see:
- Webcam feed as background (browser will ask for camera + mic permissions)
- HUD overlay with IO panel on the left
- MIC and MISTY status indicators (top-right)
- Source badge showing WEBCAM or GLASSES

### Talk to Misty

Say **"misty"** followed by a command, e.g. "misty, build me a hello world app". The flow:
1. Your speech is transcribed via Voxtral STT
2. Wake word "misty" activates the orchestrator
3. Orchestrator decides which Vibe agents to spawn
4. Agent output streams back to the IO panel in real-time

### Connect glasses (optional)

1. Install the Android app on your phone
2. Make sure phone and computer are on the same Wi-Fi network
3. The app defaults to `ws://localhost:3000/ws` — update the URL to `ws://<your-computer-ip>:3000/ws`
4. Tap **Start Streaming**
5. The browser will automatically switch from webcam to glasses feed
6. If glasses disconnect, the browser falls back to webcam after 3 seconds

#### ADB port forwarding (USB, no Wi-Fi needed)

```bash
adb reverse tcp:3000 tcp:3000
```

Then use `ws://localhost:3000/ws` as the server URL in the app.

### Install the Android APK

```bash
adb install -r android/app/build/outputs/apk/debug/app-debug.apk
```

## Testing without glasses

You can simulate a glasses sender to test the video relay pipeline:

```bash
cd prototype
node -e "
const WebSocket = require('ws');
const fs = require('fs');
const ws = new WebSocket('ws://localhost:3000/ws');
ws.on('open', () => {
  ws.send(JSON.stringify({ role: 'sender' }));
  // Replace with path to any JPEG file
  const jpg = fs.readFileSync('/path/to/any-image.jpg');
  setInterval(() => ws.send(jpg), 100);
});
"
```

## Quick reference

| Command | What it does |
|---|---|
| `cd prototype && npm run dev` | Start the server on port 3000 |
| `cd android && ./gradlew assembleDebug` | Build Android APK |
| `adb install -r android/app/build/outputs/apk/debug/app-debug.apk` | Install APK on phone |
| `adb reverse tcp:3000 tcp:3000` | Forward port over USB |
| `adb logcat -s StreamService WearablesViewModel` | View Android app logs |
| `ifconfig getifaddr en0` | Get your local IP (macOS) |

## Project Structure

```
prototype/              ← Main server + browser HUD
  server.ts             ← HTTP + WebSocket server (port 3000)
  lib/
    ws-handler.ts       ← WebSocket handler (voice, video relay, wake word)
    orchestrator.ts     ← Mistral LLM with tools (spawn/message agents)
    acp-client.ts       ← JSON-RPC client for vibe-acp subprocesses
    voxtral-client.ts   ← Mistral Voxtral STT
    ws-protocol.ts      ← Message type definitions
  public/
    index.html          ← Browser HUD
    app.js              ← Client-side: audio capture, video rendering, WebSocket
    styles.css          ← HUD styling
  sandbox/              ← Agent workspace (e.g. demo ecommerce app)

android/                ← Kotlin companion app for Meta Ray-Ban glasses
vibe-home/              ← Vibe agent configuration and skills

server/                 ← (DEPRECATED) Standalone relay server — use prototype/ instead
frontend/               ← (DEPRECATED) Standalone viewer — use prototype/ instead
```

## Bump version

To verify a new Android build deployed correctly, bump the version in `android/app/build.gradle.kts`:

```kotlin
versionCode = N
versionName = "X.Y"
buildConfigField("String", "VERSION_DISPLAY", "\"X.Y\"")
```

## Troubleshooting

| Problem | Fix |
|---|---|
| `MISTRAL_API_KEY env var required` | Create `prototype/.env.local` with your key |
| `CLEARTEXT communication not permitted` | Use ADB port forwarding, or add `networkSecurityConfig` to AndroidManifest |
| `401 Unauthorized` on Meta SDK | Check `github_token` in `android/local.properties` has `read:packages` scope |
| Glasses not found | Enable Developer Mode in Meta AI app, check Bluetooth, set battery optimization to "No restrictions" |
| Webcam not switching to glasses | Check server logs for `[server] Glasses sender connected` and `Frames relayed` messages |
| No audio / mic not working | Chrome requires HTTPS or localhost for microphone access |
