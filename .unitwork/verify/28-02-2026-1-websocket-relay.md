# Checkpoint 1: Node.js WebSocket Relay Server

## Changes
- `server/package.json` — Node project with `ws` dependency
- `server/index.js` — WebSocket server on port 8080, sender/viewer role system, binary frame relay

## AI-Verified
- [x] `npm install` succeeds with 0 vulnerabilities
- [x] Server starts and listens on port 8080
- [x] Sender connects and registers with `{"role":"sender"}`
- [x] Viewer connects and registers with `{"role":"viewer"}`
- [x] Binary frames from sender are relayed to viewer (verified with inline integration test)
- [x] Connection/disconnection tracking works correctly

## Human QA Checklist
- [ ] `cd server && npm install && node index.js` starts without errors
- [ ] Can connect with `wscat -c ws://localhost:8080`

## Confidence: 95%
