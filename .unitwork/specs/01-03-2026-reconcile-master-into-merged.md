# Reconcile master Changes into feat/merged

## Purpose & Impact
- **Why:** Teammates added TTS, status updates, orchestrator v2, AR HUD redesign, and DOM-safety improvements to master while we were merging glasses streaming. feat/merged is missing all of it.
- **Who:** Full team — demo needs both glasses streaming AND the new polish/features.
- **Success:** feat/merged has all master features (TTS, status updates, orchestrator v2, AR HUD) PLUS glasses streaming, with no regressions.

## Linear Ticket
- **Ticket ID:** None
- **URL:** N/A

---

## Approach: `git merge master` + Resolve 4 Conflicting Files

A test merge confirms `git merge master` auto-resolves the majority of files. Only **4 files** have actual conflicts (11 conflict regions total):

| File | Conflicts | Complexity |
|------|-----------|------------|
| `prototype/lib/ws-handler.ts` | 1 | Trivial — merge close handler |
| `prototype/public/app.js` | 4 | Moderate — glasses state + master's TTS/status/DOM |
| `prototype/public/index.html` | 2 | Trivial — duplicate HTML cleanup |
| `prototype/public/styles.css` | 4 | Moderate — glasses styles + AR HUD redesign |

**Auto-merged cleanly (no manual work):**
- `prototype/lib/orchestrator.ts` (feat/merged didn't touch it — master's v2 comes in clean)
- `prototype/lib/ws-protocol.ts` (RegisterMsg + StatusUpdateMsg/TtsAudioMsg/TtsStopMsg all merged)
- `prototype/lib/voxtral-client.ts` (intentionalClose flag from master merges clean)
- `prototype/lib/tts-client.ts` (new file from master)
- `prototype/server.ts` (connection routing + sandbox path both merge clean)
- `prototype/package.json` + `package-lock.json` (elevenlabs dep added)
- `.gitignore` (merged clean)
- `CLAUDE.md` (new file from master)
- `docs/plans/2026-03-01-elevenlabs-tts.md` (new file from master)
- Deletes: `prototype/sandbox/2048.html`, `prototype/sandbox/projects.json`

---

## Requirements

### Functional Requirements
- [ ] FR1: All master features work (TTS, status updates, orchestrator v2 with waitForAgent)
- [ ] FR2: All glasses streaming features work (frame relay, rendering, webcam fallback)
- [ ] FR3: Source indicator shows GLASSES/WEBCAM state
- [ ] FR4: AR HUD styling from master (corners, status pills, glassmorphism, animations)
- [ ] FR5: No regressions in voice flow (mic → Voxtral → wake word → orchestrator → agents)

### Non-Functional Requirements
- [ ] NFR1: DOM-based rendering (no innerHTML) for security
- [ ] NFR2: Binary frame handling doesn't interfere with JSON message processing

### Out of Scope
- Android audio routing through server
- Any new feature development
- Deleting the standalone server/frontend (already deprecated with comments)

---

## Implementation Units

### Unit 1: Run `git merge master` and resolve auto-mergeable files
**Changes:**
- Run `git merge master --no-commit` to bring in all master changes
- This auto-resolves ~12 files including orchestrator.ts, ws-protocol.ts, server.ts, tts-client.ts, voxtral-client.ts, package.json, CLAUDE.md, .gitignore
- Leaves 4 files with conflict markers to resolve manually

**Self-Verification:** `git diff --name-only --diff-filter=U` shows exactly 4 conflicted files
**Human QA:** N/A
**Confidence Ceiling:** 99%

### Unit 2: Resolve `prototype/lib/ws-handler.ts` (1 conflict)
**Changes:**
- Single conflict in the close handler: merge both sides
  - KEEP feat/merged: `browserClients.delete(ws)` + "browser connection closed" log
  - ADD master: `tts.stop()` call on close
  - Result: close handler does both — removes from browserClients AND stops TTS
- Verify all glasses relay code preserved: `handleSenderConnection()`, `MAX_BUFFER`, binary relay, `browserClients` parameter
- Verify all master additions present: TtsClient import/init, `orchestratorBusy` flag, `tts.stop()` on wake, `tts.speak()` in `onText`, `onStatusUpdate`/`onBusyStateChange` callbacks, `if (orchestratorBusy) return` guard in `renewWakeTimer()`

**Self-Verification:** TypeScript compiles; both code paths present
**Human QA:** N/A (verified in final integration)
**Confidence Ceiling:** 95%

### Unit 3: Resolve `prototype/public/index.html` (2 conflicts)
**Changes:**
- Conflict 1 (line ~13): Comment above webcam video element — take master's version (no comment, cleaner)
- Conflict 2 (lines ~39-53): feat/merged has duplicate `#wake-indicator` and `#source-indicator` that master reorganized into `#status-bar`
  - Take master's version (empty — elements already moved to `#status-bar` block above)
  - ADD `#source-indicator` element into the `#status-bar` as an additional status pill (glasses/webcam indicator)
- Verify preserved: `<img id="glasses-frame">` element, Google Fonts imports, HUD corner brackets, status bar with pills

**Self-Verification:** All element IDs referenced in app.js exist in HTML
**Human QA:** Visual inspection
**Confidence Ceiling:** 92%

### Unit 4: Resolve `prototype/public/styles.css` (4 conflicts)
**Changes:**
- Take master's complete AR HUD redesign as the base (CSS variables, glassmorphism, animations, corner brackets, status pills, thinking indicator)
- Merge in feat/merged's glasses-specific styles:
  - `#glasses-frame`: `position: fixed; top: 0; left: 0; width: 100vw; height: 100vh; object-fit: contain; z-index: 1; background: #000;`
  - `#source-indicator`: positioning and `.source-glasses` (green) / `.source-webcam` (gray) color states
- Ensure z-index layering: webcam (0) < glasses-frame (1) < HUD overlay (2+)
- Preserve all master animations: `@keyframes breathe`, `panelPulse`, `lineIn`, `spin`, `textPulse`

**Self-Verification:** All CSS classes referenced in HTML/JS exist in stylesheet
**Human QA:** Visual inspection — AR HUD + glasses frame rendering
**Confidence Ceiling:** 85%

### Unit 5: Resolve `prototype/public/app.js` (4 conflicts — most complex)
**Changes:**
- Resolve 4 conflict regions merging glasses frame handling with master's TTS/status/DOM improvements:
  1. **State variables**: Keep glasses state (`glassesFrameEl`, `pendingGlassesFrame`, etc.) AND master's TTS/status state (`statuses`, `ttsQueue`, `isProcessing`, etc.)
  2. **DOM references**: Keep `#glasses-frame` element ref AND master's new element refs
  3. **WS setup**: Keep `binaryType = "arraybuffer"` for glasses frames AND master's message routing
  4. **Message handler**: Keep binary ArrayBuffer → `handleGlassesFrame()` path AND add `status_update`, `tts_audio`, `tts_stop` cases to `handleServerMessage()`
- Verify preserved from feat/merged: `handleGlassesFrame()`, `setGlassesActive()`, webcam fallback timer, source indicator updates
- Verify preserved from master: `handleStatusUpdate()`, `renderStatusBar()`, `handleTtsAudio()`, `playNextTts()`, `handleTtsStop()`, `setProcessing()`, DOM-based IO rendering, `isSnapshotDebug()` filtering, `handleWakeState()` stops TTS

**Self-Verification:** All message types handled, no console errors, glasses + TTS code paths present
**Human QA:** Full integration test
**Confidence Ceiling:** 78%

### Unit 6: Install dependencies and verify TypeScript compilation
**Changes:**
- Run `cd prototype && npm install` to install @elevenlabs/elevenlabs-js
- Run `cd prototype && npx tsc --noEmit` to verify compilation
- Do NOT start the server (per project instructions)

**Self-Verification:** `npm install` exits 0, `tsc --noEmit` exits 0 with no errors
**Human QA:** N/A
**Confidence Ceiling:** 95%

---

## Plan Review Findings

### Verified & Addressed
| Finding | Status | Action |
|---------|--------|--------|
| "orchestrator.ts was modified on feat/merged" | **DISMISSED** — git log confirms zero commits on feat/merged touched it | No action needed, git merge handles it |
| "git merge handles most files" | **VERIFIED** — test merge confirms only 4 conflicted files | Plan restructured around `git merge master` |
| "ws-protocol.ts needs manual merge" | **DISMISSED** — auto-merges clean | Removed from manual units |
| "server.ts needs manual merge" | **DISMISSED** — auto-merges clean | Removed from manual units |
| "voxtral-client.ts not addressed" | **DISMISSED** — auto-merges clean (feat/merged didn't touch it) | Git merge handles it |
| "No test infrastructure exists" | **VERIFIED** — only `tsc --noEmit` available | Unit 6 uses tsc only |
| "renewWakeTimer needs orchestratorBusy guard" | **VERIFIED** | Noted in Unit 2 |
| "setAwake(true) should stop TTS" | **VERIFIED** | Handled by git merge (master's code comes in) |
| "handleConnection signature must be preserved" | **VERIFIED** | Git merge preserves feat/merged's signature |
| "source-indicator needs to move into status-bar" | **VERIFIED** | Noted in Unit 3 |

---

## Verification Plan

### Agent Self-Verification
- `tsc --noEmit` passes with zero errors
- No conflict markers (`<<<<<<<`) remain in any file
- All message types in ws-protocol.ts are handled in app.js switch cases
- All element IDs in app.js exist in index.html
- All CSS classes in index.html/app.js exist in styles.css

### Human QA Checklist
- [ ] Start server (`cd prototype && npm run dev`)
- [ ] Open browser to `http://localhost:3000` — see AR HUD with corner brackets, status pills
- [ ] Verify webcam background shows with "WEBCAM" source indicator
- [ ] Say "misty, hello" — verify:
  - [ ] Wake indicator activates
  - [ ] "Misty is thinking..." status chip appears
  - [ ] TTS audio plays Misty's response
  - [ ] IO panel shows response text
- [ ] Connect test-sender/Android to `ws://localhost:3000/ws`
  - [ ] Verify glasses video replaces webcam background
  - [ ] Source indicator switches to "GLASSES" (green)
  - [ ] HUD overlay renders on top of glasses feed
- [ ] Disconnect glasses sender
  - [ ] Webcam fallback re-activates after ~3 seconds
  - [ ] Source indicator switches back to "WEBCAM" (gray)
- [ ] Spawn an agent via voice — verify agent IO lines appear in panel

## Spec Changelog
- 01-03-2026: Initial reconciliation spec from branch analysis
- 01-03-2026: Revised after plan review — use `git merge master` (auto-resolves 12+ files), reduce to 6 units for 4 conflicted files + npm install + tsc check
