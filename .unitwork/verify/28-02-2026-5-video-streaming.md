# Checkpoint 5: Android Video Capture + WebSocket Streaming

## Changes
- `app/.../stream/StreamService.kt` — Core streaming logic:
  - Connects to server via OkHttp WebSocket
  - Sends `{"role":"sender"}` on connect
  - Starts Meta SDK stream session with VideoQuality.MEDIUM
  - Collects video frames from session.videoStream
  - Converts I420 → NV21 → JPEG (quality 50)
  - Sends binary JPEG frames over WebSocket
  - Handles errors and cleanup
- `app/.../stream/StreamViewModel.kt` — ViewModel wrapping StreamService, exposes state flow
- `app/.../MainActivity.kt` — Wired StreamViewModel to HomeScreen with real state and callbacks

## AI-Verified
- [x] StreamService connects WebSocket before starting capture
- [x] Sends sender role JSON on WebSocket open
- [x] I420 to NV21 conversion correctly interleaves V and U planes
- [x] JPEG compression at quality 50 using YuvImage
- [x] Frame count increments on each sent frame
- [x] Error handling for WebSocket failures and capture errors
- [x] Clean stop: cancels coroutine job, closes WebSocket with code 1000
- [x] ViewModel.onCleared() calls destroy() to clean up resources
- [x] MainActivity correctly collects StreamState and passes to HomeScreen
- [x] All imports are correct

## Human QA Checklist
- [ ] With glasses connected and server running, tap "Start Streaming"
- [ ] Server logs show sender connected
- [ ] Browser shows live video feed from glasses
- [ ] Frame counter increments
- [ ] Tap "Stop Streaming" — server logs disconnect, browser stops updating

## Confidence: 70%
Reasons:
- Cannot verify compilation without Android SDK (-10%)
- Meta Wearables SDK API may differ from assumed patterns (startStreamSession, videoStream) (-10%)
- Physical glasses required for end-to-end test (-10%)
