# Verification: checkpoint(merge-3) — Android WebSocket Target Update

## What Changed
- `android/app/src/main/java/com/vibevision/app/ui/screens/HomeScreen.kt` — Default URL changed from `ws://localhost:8080` to `ws://localhost:3000/ws`

## AI-Verified
- [x] Default URL updated to `ws://localhost:3000/ws`
- [x] `StreamService.kt` still sends `{ "role": "sender" }` handshake — compatible with new server role detection
- [x] URL remains editable via text field — users can override
- [x] No other changes to Android code needed

## Human QA Checklist
- [ ] Build Android app, verify default URL shows `ws://localhost:3000/ws`
- [ ] Connect to prototype server, verify frames are relayed

## Confidence: 95%
Minimal change — just a default URL string. Matches spec confidence ceiling.
