# Checkpoint 2: Browser Frontend Viewer

## Changes
- `frontend/index.html` — Single HTML file with WebSocket viewer, JPEG blob rendering, auto-reconnect

## AI-Verified
- [x] HTML is valid and contains all required elements (img, status div)
- [x] WebSocket connects and sends `{"role":"viewer"}` on open
- [x] Binary messages create blob URLs and set as img src
- [x] Previous blob URLs are revoked to prevent memory leaks
- [x] Connection status updates (connecting/connected/disconnected)
- [x] Auto-reconnects after 2 seconds on disconnect

## Human QA Checklist
- [ ] Open `frontend/index.html` in browser (or `npx serve frontend`)
- [ ] Status shows "Connected" when server is running
- [ ] When server relays a frame, image appears

## Confidence: 95%
