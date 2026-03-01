# Code Review: Ray-Ban Video Streaming Pipeline

## Summary
- P1 Issues: 9 (9 correctness — all SDK API mismatches preventing compilation)
- P2 Issues: 7 (5 correctness, 2 cleanliness)
- P3 Issues: 6 (informational — security hardening, simplicity, architecture)

## P1 - Critical Issues (Tier 1 — Correctness)

All P1 issues are SDK API mismatches verified against the actual Meta Wearables SDK repo
(https://github.com/facebook/meta-wearables-dat-android) and the meta-lens-ai reference project
(https://github.com/przemek-nowicki/meta-lens-ai). These prevent the Android code from compiling.

### 1. Wrong Maven URL org
**Location:** `android/settings.gradle.kts:17`
**Issue:** Uses `anthropic/meta-wearables-dat-android` — should be `facebook/meta-wearables-dat-android`.
Also, username should be `""` (empty string), not a gradle property.

### 2. Wrong import paths (all Android files)
**Issue:** All imports use `com.meta.wearable.*` — actual SDK uses `com.meta.wearable.dat.core.*` and `com.meta.wearable.dat.camera.*`.
- `Wearables` → `com.meta.wearable.dat.core.Wearables`
- `WearableDevice` → does not exist; use `DeviceIdentifier` from `com.meta.wearable.dat.core.types`
- `VideoQuality` → `com.meta.wearable.dat.camera.types.VideoQuality`

### 3. Wrong device discovery API
**Location:** `WearablesViewModel.kt:31`
**Issue:** `Wearables.connectedDevices` does not exist. Use `Wearables.devices` (Flow<Set<DeviceIdentifier>>).
Need `AutoDeviceSelector` from `com.meta.wearable.dat.core.selectors` for device selection.

### 4. Wrong startStreamSession signature
**Location:** `StreamService.kt:77`
**Issue:** `Wearables.startStreamSession(VideoQuality.MEDIUM)` — wrong signature.
Actual: `Wearables.startStreamSession(context, deviceSelector, StreamConfiguration(VideoQuality.MEDIUM, 24))`
Requires import of `com.meta.wearable.dat.camera.startStreamSession` extension function.

### 5. Wrong frame data type
**Location:** `StreamService.kt:83`
**Issue:** `frame.data` (ByteArray) does not exist. Actual: `frame.buffer` (ByteBuffer).
Must extract bytes: `val bytes = ByteArray(buffer.remaining()); val pos = buffer.position(); buffer.get(bytes); buffer.position(pos)`

### 6. Wrong manifest meta-data keys
**Location:** `AndroidManifest.xml:16-21`
**Issue:** `com.meta.wearable.developer_mode` does not exist in SDK.
`com.meta.wearable.application_id` → should be `com.meta.wearable.mwdat.APPLICATION_ID`

### 7. SDK init in wrong location
**Location:** `VibeVisionApplication.kt:9`
**Issue:** SDK should be initialized in Activity after permissions are granted, not in Application.onCreate().
Reference: meta-lens-ai initializes in Activity.

### 8. Missing wearable camera permission flow
**Issue:** SDK requires checking `Wearables.checkPermissionStatus(Permission.CAMERA)` and using
`Wearables.RequestPermissionContract()` before streaming. Entirely missing from our implementation.

### 9. Missing device registration flow
**Issue:** SDK requires monitoring `Wearables.registrationState` and calling `Wearables.startRegistration(activity)`.
Without registration, no devices appear in `Wearables.devices`.

## P2 - Important Issues

### Correctness Issues

### 10. No backpressure on server relay (PERFORMANCE)
**Location:** `server/index.js:34-38`
**Issue:** No check on `viewer.bufferedAmount` before sending. A slow viewer causes unbounded memory growth.
**Fix:** Add `viewer.bufferedAmount < MAX_BUFFER` guard before sending.

### 11. Non-atomic state mutation race condition (ARCHITECTURE)
**Location:** `StreamService.kt:62, 90`
**Issue:** `_state.value = _state.value.copy(...)` is read-then-write from multiple threads (OkHttp callbacks + IO dispatcher).
**Fix:** Use `_state.update { it.copy(...) }` for atomic compare-and-set.

### 12. Unmanaged CoroutineScope leak (ARCHITECTURE)
**Location:** `StreamService.kt:36`
**Issue:** `CoroutineScope(Dispatchers.IO)` is never cancelled. Even after `stop()`, the scope lives forever.
**Fix:** Use `SupervisorJob()` and cancel in `destroy()`.

### 13. Server error handler doesn't clean up Sets
**Location:** `server/index.js:52-54`
**Issue:** `ws.on("error")` logs but doesn't remove socket from senders/viewers Sets.
**Fix:** Add `senders.delete(ws)` / `viewers.delete(ws)` + `ws.terminate()` in error handler.

### 14. Missing session.close() in stop()
**Location:** `StreamService.kt:147-153`
**Issue:** `stop()` cancels the job and closes WebSocket but never calls `session.close()` on the StreamSession.
**Fix:** Store session reference and call `session.close()` in `stop()`.

### Cleanliness Issues

### 15. Server has no maxPayload limit
**Location:** `server/index.js:4`
**Issue:** Default ws maxPayload is 100MB. Should set a reasonable limit for JPEG frames.
**Fix:** `new WebSocketServer({ port: PORT, maxPayload: 512 * 1024 })`.

### 16. No handshake timeout for role assignment
**Location:** `server/index.js:9`
**Issue:** Connections that never send a role message stay open indefinitely.
**Fix:** Add 5-second timeout to terminate connections without role assignment.

## P3 - Nice-to-Have (Informational)

- **Security:** No authentication on WebSocket server (acceptable for local hackathon)
- **Security:** Plaintext ws:// transport (acceptable for local dev)
- **Performance:** No client-side frame dropping in frontend (acceptable for low FPS)
- **Performance:** Fixed reconnect delay (no exponential backoff)
- **Architecture:** StreamService combines 3 concerns (networking, capture, state)
- **Architecture:** HomeScreen receives ViewModel directly instead of state

## Existing Code Issues (Informational)
None — all code is new in this change.

## What's Good
- Extremely clean, minimal codebase — 57-line server, 99-line frontend
- Correct I420→NV21→JPEG conversion algorithm matches meta-lens-ai reference
- Good separation between server/frontend/android layers
- Proper blob URL cleanup in frontend prevents memory leaks
- Auto-reconnect in frontend viewer
- Clean MVVM pattern in Android code

## Review Status
- [ ] All P1s resolved (SDK API mismatches)
- [ ] P2s addressed or explicitly deferred
- [ ] P3s documented for future consideration
