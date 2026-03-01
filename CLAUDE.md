# Misty AR HUD

Voice-controlled AR HUD overlay (vanilla JS/HTML/CSS) with a Node.js + TypeScript backend.

## Key Files

- **HUD UI**: `prototype/public/index.html`, `prototype/public/styles.css`, `prototype/public/app.js`
- **Backend**: `prototype/lib/orchestrator.ts`, `prototype/lib/ws-handler.ts`, `prototype/lib/ws-protocol.ts`

## "HUD" refers to

The transparent overlay UI rendered on top of a webcam feed in `prototype/public/`. Main elements:
- **IO Panel** (`#io-panel`) — left-side terminal panel showing agent/user/system output
- **Status Bar** (`#status-bar`) — top-right pills for wake state ("MISTY") and mic status
- **Corner Brackets** (`.hud-corner`) — decorative corners framing the viewport
- **Thinking Indicator** (`.thinking-line`) — spinning arc + "processing" text
- **Error Toast** (`#error-display`) — bottom-center notification

## Stack

- Frontend: Vanilla HTML/CSS/JS, Google Fonts (Chakra Petch, Outfit)
- Backend: Node.js, TypeScript, WebSocket (`ws`)
- AI: Mistral (via Vercel AI SDK), ElevenLabs TTS, Voxtral STT
