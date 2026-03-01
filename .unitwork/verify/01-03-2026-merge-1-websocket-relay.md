# Verification: checkpoint(merge-1) — Video Frame Relay in ws-handler.ts

## What Changed
- `prototype/lib/ws-protocol.ts` — Added `RegisterMsg` type to `ClientMsg` union
- `prototype/lib/ws-handler.ts` — Added `handleSenderConnection()` for Android glasses relay; updated `handleConnection()` to accept `browserClients` set and optional `firstMessage` replay; added backpressure logic (1MB buffer limit); cleanup removes client from set
- `prototype/server.ts` — Added connection role detection: first message determines sender vs browser; tracks `browserClients` set globally; handshake timeout falls back to browser client

## AI-Verified
- [x] TypeScript compiles with no new errors in modified files
- [x] `handleSenderConnection` relays binary frames to all clients in `browserClients` set
- [x] Backpressure check: `client.bufferedAmount < MAX_BUFFER` (1MB) before sending
- [x] Frame relay logs every 100 frames
- [x] Server distinguishes sender (`{ role: "sender" }`) from browser (any other JSON)
- [x] Handshake timeout (5s) falls back to browser client for backward compatibility
- [x] Browser client removed from `browserClients` set on close
- [x] First message replay ensures no lost messages during role detection
- [x] `register` message type handled (no-op, client already tracked)

## Human QA Checklist
- [ ] Start server, connect a test sender sending `{ role: "sender" }` then binary frames
- [ ] Verify frames are relayed to connected browser clients
- [ ] Verify existing voice/orchestrator flow still works (no regression)

## Confidence: 90%
Matches spec confidence ceiling. Binary relay logic is ported from proven `server/index.js`. Cannot fully test without running server + sender.
