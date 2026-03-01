# Code Review v2: VibeVision — Ray-Ban Video Streaming Pipeline

## Context
Post-checkpoint(6) review. All 9 P1 + 7 P2 issues from v1 review have been fixed.
This review verifies those fixes and identifies new findings by comparing against:
- Official SDK sample: `github.com/facebook/meta-wearables-dat-android/samples/CameraAccess`
- Reference project: `github.com/przemek-nowicki/meta-lens-ai`

## v1 Fix Verification — All PASS
- [x] Maven URL corrected to `facebook/meta-wearables-dat-android`
- [x] Import paths corrected to `com.meta.wearable.dat.core.*` / `com.meta.wearable.dat.camera.*`
- [x] Device discovery uses `AutoDeviceSelector` + `Wearables.devices`
- [x] `startStreamSession` signature matches SDK (context, deviceSelector, StreamConfiguration)
- [x] Frame data uses `frame.buffer` (ByteBuffer) not `frame.data`
- [x] Manifest meta-data key is `com.meta.wearable.mwdat.APPLICATION_ID`
- [x] SDK initialized in Activity after permissions, not in Application
- [x] Wearable camera permission flow implemented
- [x] Device registration flow implemented
- [x] Server backpressure check on `viewer.bufferedAmount`
- [x] Atomic state updates via `_state.update { }`
- [x] SupervisorJob + cancellation in destroy()
- [x] Server error handler cleans up Sets + terminates
- [x] `streamSession?.close()` called in stop()
- [x] `maxPayload: 512 * 1024` set on server
- [x] Handshake timeout implemented

## Summary
- P1 Issues: 1 (1 correctness)
- P2 Issues: 7 (5 correctness, 2 cleanliness)
- P3 Issues: 7 (informational)

---

## P1 — Critical Issues

### Correctness

### 1. [TYPE_SAFETY_IMPROVEMENT] String-based enum comparison for session state
**Location:** `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt:98`
**Agents:** type-safety, architecture, patterns-utilities (3/6 agents flagged)
**Verification:** VERIFIED against official SDK sample

**Issue:** Session state is compared via string name instead of SDK enum type:
```kotlin
if (sessionState.name == "CLOSED" || sessionState.name == "STOPPED") {
```

The official CameraAccess sample uses direct enum comparison:
```kotlin
if (currentState == StreamSessionState.STOPPED) { stopStream() }
```

This is a latent bug: if the SDK renames enum members or the `.name` property differs from the expected string (e.g., `Stopped` vs `STOPPED`), the comparison fails silently and the UI shows "streaming" when the session is actually dead. Additionally, `"CLOSED"` may not exist as a valid `StreamSessionState` variant — the official sample only checks for `STOPPED`.

**Fix:**
```kotlin
import com.meta.wearable.dat.camera.types.StreamSessionState

session.state.collect { sessionState ->
    if (sessionState == StreamSessionState.STOPPED) {
        if (_state.value.isStreaming) {
            _state.update { it.copy(isStreaming = false) }
        }
    }
}
```

---

## P2 — Important Issues

### Correctness

### 2. [NULL_HANDLING] checkPermissionStatus failure silently swallowed
**Location:** `android/app/src/main/java/com/vibevision/app/MainActivity.kt:68-69`
**Agents:** type-safety, patterns-utilities (2/6 agents flagged)
**Verification:** VERIFIED against official SDK sample

**Issue:** `Wearables.checkPermissionStatus(Permission.CAMERA)` returns a Result type, but errors are silently discarded via `getOrNull()`. The official sample explicitly handles failures:
```kotlin
result.onFailure { error, _ -> setRecentError("Permission check error: ${error.description}") }
```

Our code maps SDK errors to null, which accidentally falls through to the permission request — correct behavior by coincidence, but real errors are invisible.

**Fix:**
```kotlin
private fun requestWearablePermissionAndShow() {
    val statusResult = Wearables.checkPermissionStatus(Permission.CAMERA)
    statusResult.onFailure { error, _ ->
        android.util.Log.w("MainActivity", "Permission check failed: ${error.description}")
    }
    val status = statusResult.getOrNull()
    if (status == PermissionStatus.Granted) {
        showApp()
    } else {
        wearablePermissionLauncher.launch(Permission.CAMERA)
    }
}
```

### 3. [NULL_HANDLING] CancellationException swallowed in registration monitoring
**Location:** `android/app/src/main/java/com/vibevision/app/wearables/WearablesViewModel.kt:56`
**Agents:** type-safety
**Verification:** VERIFIED — `catch (_: Exception)` catches `CancellationException`, breaking Kotlin structured concurrency

**Issue:** `catch (_: Exception) { }` silently swallows all exceptions including `CancellationException`. In coroutines, catching `CancellationException` prevents proper structured concurrency cancellation propagation.

**Fix:**
```kotlin
import kotlinx.coroutines.CancellationException

viewModelScope.launch {
    try {
        Wearables.registrationState.collect { regState ->
            _state.update { it.copy(registrationState = regState) }
        }
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        android.util.Log.w("WearablesViewModel", "Registration state monitoring failed", e)
    }
}
```

### 4. [TYPE_SAFETY_IMPROVEMENT] Unvalidated URL input can crash app
**Location:** `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt:58-63`
**Agents:** type-safety, security
**Verification:** VERIFIED — `Request.Builder().url(serverUrl)` throws `IllegalArgumentException` on malformed URLs, uncaught

**Issue:** User-entered text from the server URL field is passed directly to OkHttp with no validation. A malformed URL (empty string, missing scheme, typo) will crash the app.

**Fix:**
```kotlin
fun start(serverUrl: String) {
    if (_state.value.isStreaming) return

    val trimmed = serverUrl.trim()
    if (trimmed.isEmpty() || (!trimmed.startsWith("ws://") && !trimmed.startsWith("wss://"))) {
        _state.update { it.copy(error = "Invalid URL: must start with ws:// or wss://") }
        return
    }

    val request = try {
        Request.Builder().url(trimmed).build()
    } catch (e: IllegalArgumentException) {
        _state.update { it.copy(error = "Malformed URL: ${e.message}") }
        return
    }

    _state.update { StreamState(isStreaming = true) }
    // ... rest of method
}
```

### 5. [PERFORMANCE_OPTIMIZATION] Per-frame allocations cause GC pressure at 24fps
**Location:** `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt:125-141`
**Agents:** performance
**Verification:** VERIFIED — ~24MB/s of short-lived allocations (4 byte arrays per frame)

**Issue:** Each frame allocates: I420 ByteArray, NV21 ByteArray, ByteArrayOutputStream + internal buffer, and final toByteArray() copy. At 24fps on a 640x480 frame, that's ~1MB/frame, ~24MB/s of GC pressure causing visible frame jitter.

**Fix:** Reuse buffers across frames:
```kotlin
private var reusableI420Buffer: ByteArray? = null
private var reusableNv21Buffer: ByteArray? = null
private val jpegOutputStream = ByteArrayOutputStream(65536)

private fun convertFrameToJpeg(frame: VideoFrame): ByteArray? {
    return try {
        val buffer = frame.buffer
        val needed = buffer.remaining()
        val bytes = reusableI420Buffer?.takeIf { it.size >= needed }
            ?: ByteArray(needed).also { reusableI420Buffer = it }
        val pos = buffer.position()
        buffer.get(bytes, 0, needed)
        buffer.position(pos)

        val ySize = frame.width * frame.height
        val nv21Size = ySize + ySize / 2
        val nv21 = reusableNv21Buffer?.takeIf { it.size >= nv21Size }
            ?: ByteArray(nv21Size).also { reusableNv21Buffer = it }

        i420ToNv21Into(bytes, nv21, frame.width, frame.height)
        val yuvImage = YuvImage(nv21, ImageFormat.NV21, frame.width, frame.height, null)
        jpegOutputStream.reset()
        yuvImage.compressToJpeg(Rect(0, 0, frame.width, frame.height), 50, jpegOutputStream)
        jpegOutputStream.toByteArray()
    } catch (e: Exception) { null }
}
```

### Cleanliness

### 6. [BETTER_IMPLEMENTATION_APPROACH] SDK version 0.3.0 behind official 0.4.0
**Location:** `android/gradle/libs.versions.toml:8`
**Agents:** patterns-utilities
**Verification:** VERIFIED — official sample and README both specify 0.4.0

**Issue:** `metaWearables = "0.3.0"` is one minor version behind the official sample's `0.4.0`. Pre-1.0 SDK means API changes between versions.

**Fix:** `metaWearables = "0.4.0"` (test after upgrade)

### 7. [PERFORMANCE_OPTIMIZATION] StateFlow update per frame causes 24 recompositions/sec
**Location:** `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt:113`
**Agents:** performance, architecture
**Verification:** VERIFIED — `_state.update { it.copy(frameCount = it.frameCount + 1) }` on every frame

**Issue:** Incrementing `frameCount` per frame triggers 24 Compose recompositions/sec. Humans can't read a counter that fast.

**Fix:**
```kotlin
private var localFrameCount = 0L
private var lastUiUpdateTime = 0L

// In collect block:
if (jpeg != null) {
    webSocket?.send(jpeg.toByteString())
    localFrameCount++
    val now = System.currentTimeMillis()
    if (now - lastUiUpdateTime > 500) {
        lastUiUpdateTime = now
        _state.update { it.copy(frameCount = localFrameCount) }
    }
}
```

---

## P3 — Nice-to-Have

### 8. Unused `runBlocking` import
**Location:** `MainActivity.kt:22`
Dead import, leftover from earlier implementation.

### 9. Empty `VibeVisionApplication` class
**Location:** `VibeVisionApplication.kt:5`
Application subclass with no overrides. Can be deleted (remove manifest reference too).

### 10. No frame dropping in frontend viewer
**Location:** `frontend/index.html:73-83`
Frames render without `requestAnimationFrame` gating. On slow machines, frames queue up in image decode pipeline.

### 11. CoroutineScope cleanup not exception-resilient
**Location:** `StreamService.kt:166-182`
If `streamSession?.close()` throws in `stop()`, `webSocket?.close()` never runs. Wrap cleanup steps in `runCatching`.

### 12. `StreamState` data class defined in wrong file
**Location:** `StreamService.kt:32-36`
Should be in `StreamViewModel.kt` to match the `WearablesState`/`WearablesViewModel` pattern.

### 13. Security: No authentication on WebSocket relay
**Location:** `server/index.js`
Anyone on the network can connect as sender or viewer. Acceptable for hackathon/localhost demo. For any public demo, add a shared secret token (~10 lines of code).

### 14. Security: Plaintext ws:// transport
**Location:** `server/index.js:7`, `frontend/index.html:61`
Video transmitted unencrypted. Acceptable for localhost demo.

---

## Existing Code Issues (Informational)
None — all code is new in this change.

## What's Good
- All 16 v1 review findings are properly fixed
- SDK API usage matches official CameraAccess sample (imports, classes, patterns)
- Correct I420→NV21→JPEG pipeline matching reference implementation
- Clean MVVM architecture with proper ViewModel lifecycle management
- SupervisorJob + cancellation on destroy (addresses v1 scope leak)
- Atomic StateFlow updates everywhere (addresses v1 race condition)
- Server backpressure, maxPayload, handshake timeout all implemented
- Frontend blob URL cleanup prevents memory leaks
- Auto-reconnect in frontend viewer
- Extremely lean codebase: 72-line server, 99-line frontend

## Review Status
- [ ] All P1s resolved (1: string-based enum comparison)
- [ ] P2s addressed or explicitly deferred (7 items)
- [ ] P3s documented for future consideration (7 items)
