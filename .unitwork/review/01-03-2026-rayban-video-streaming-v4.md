# Code Review v4: VibeVision - Ray-Ban Video Streaming

## Summary
- P1 Issues: 2 (2 correctness, 0 cleanliness)
- P2 Issues: 3 (2 correctness, 1 cleanliness)
- P3 Issues: 6 (noted, not blocking)

## SDK Compliance Check (vs meta-wearables-dat-android v0.4.0)

All SDK API usage is correct and matches the official patterns:
- `Wearables.initialize(this)` - correct
- `Wearables.startRegistration(this@MainActivity)` - correct for v0.4.0 (takes Activity)
- `Wearables.RequestPermissionContract()` - correct for v0.2.0+ naming
- `Wearables.checkPermissionStatus(Permission.CAMERA)` - correct DatResult pattern
- `AutoDeviceSelector()` + `deviceSelector.activeDevice(Wearables.devices)` - correct Flow pattern
- `Wearables.startStreamSession()` with `StreamConfiguration(VideoQuality.MEDIUM, 24)` - correct
- `session.videoStream.collect {}` / `session.state.collect {}` - correct
- `frame.buffer` for VideoFrame data access - correct

Note: Spec says ~10fps but code uses 24fps. SDK supports 30, 24, 15, 7, or 2 fps. 24fps is fine.

## Architecture Comparison (vs meta-lens-ai)

Both projects follow similar patterns:
- Jetpack Compose + Material3 UI
- Meta Wearables SDK for glasses connectivity
- OkHttp for networking
- MVVM with StateFlow

VibeVision uses WebSocket for frame relay (appropriate for browser viewing).
meta-lens-ai uses RTMP for YouTube/Twitch streaming (different use case).

Both are valid approaches for their respective goals.

---

## P1 - Critical Issues

### Correctness

#### 1. [AUTHORIZATION_BYPASS] Unlimited unauthenticated senders

**Location:** `server/index.js:27-30`
**Tier:** 1 (Correctness)

**Issue:** Any client can register as a "sender" with no authentication or sender limit. Multiple senders can inject arbitrary JPEG frames into the stream, spoofing the video feed.

**Why:** Even for a hackathon demo, a single-sender limit is trivial and prevents accidental interference when multiple devices connect.

**Fix:**
```javascript
// Before
if (msg.role === "sender") {
  role = "sender";
  senders.add(ws);

// After
const MAX_SENDERS = 1;

if (msg.role === "sender") {
  if (senders.size >= MAX_SENDERS) {
    ws.close(4001, "Maximum senders reached");
    clearTimeout(handshakeTimer);
    return;
  }
  role = "sender";
  senders.add(ws);
```

#### 2. [SENSITIVE_DATA_EXPOSURE] No root .gitignore

**Location:** Project root (missing file)
**Tier:** 1 (Correctness)

**Issue:** There is no root-level `.gitignore`. While `android/.gitignore` covers `local.properties`, there is no defense-in-depth at the repo root. Any `.env` files, credentials, or IDE files at the root level will be tracked by git.

**Fix:** Create a root `.gitignore`:
```
# Credentials
.env
**/local.properties

# IDE
.idea/
.vscode/
*.iml

# OS
.DS_Store
Thumbs.db

# Node
node_modules/
```

---

## P2 - Important Issues

### Correctness

#### 3. [PERFORMANCE_OPTIMIZATION] Byte-by-byte UV interleave on 24fps hot path

**Location:** `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt:183-187`
**Tier:** 1 (Correctness)

**Issue:** The I420-to-NV21 UV interleave loop processes one byte at a time. For a 640x480 frame, that's ~153,600 array accesses per frame, 24 times per second (~3.7M array accesses/sec) on constrained mobile hardware.

**Fix:** Unroll the loop to process 4 bytes at a time:
```kotlin
// Before
for (i in 0 until uvSize) {
    nv21[nv21Offset++] = bytes[vOffset + i]
    nv21[nv21Offset++] = bytes[uOffset + i]
}

// After
var i = 0
val end4 = uvSize - (uvSize % 4)
while (i < end4) {
    nv21[nv21Offset]     = bytes[vOffset + i]
    nv21[nv21Offset + 1] = bytes[uOffset + i]
    nv21[nv21Offset + 2] = bytes[vOffset + i + 1]
    nv21[nv21Offset + 3] = bytes[uOffset + i + 1]
    nv21[nv21Offset + 4] = bytes[vOffset + i + 2]
    nv21[nv21Offset + 5] = bytes[uOffset + i + 2]
    nv21[nv21Offset + 6] = bytes[vOffset + i + 3]
    nv21[nv21Offset + 7] = bytes[uOffset + i + 3]
    nv21Offset += 8
    i += 4
}
while (i < uvSize) {
    nv21[nv21Offset++] = bytes[vOffset + i]
    nv21[nv21Offset++] = bytes[uOffset + i]
    i++
}
```

#### 4. [PERFORMANCE_OPTIMIZATION] Missing WebSocket send backpressure on Android

**Location:** `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt:136`
**Tier:** 1 (Correctness)

**Issue:** `webSocket?.send(jpeg)` discards the return value. OkHttp returns `false` when the write queue is full. Under network congestion, frames queue unboundedly in OkHttp's internal buffer, risking OOM on the Android device.

**Fix:**
```kotlin
// Before
webSocket?.send(jpeg)

// After
val ws = webSocket
if (ws != null && ws.queueSize() < 256 * 1024) {
    ws.send(jpeg)
}
```

### Cleanliness

#### 5. [REDUNDANT_LOGIC] destroy() is a no-op wrapper around stop()

**Location:** `android/app/src/main/java/com/vibevision/app/stream/StreamService.kt:210-212`
**Tier:** 2 (Cleanliness)

**Issue:** `destroy()` calls `stop()` and nothing else. Two methods for the same behavior.

**Fix:** Remove `destroy()`, call `stop()` directly from `StreamViewModel.onCleared()`.

---

## P3 - Nice-to-Have

1. **[PERFORMANCE]** Add `pingInterval(15, TimeUnit.SECONDS)` to OkHttpClient for dead connection detection (`StreamService.kt:218`)
2. **[PERFORMANCE]** Cache `YuvImage` instance when frame dimensions don't change (`StreamService.kt:189`)
3. **[SECURITY]** Add WebSocket origin checking via `verifyClient` callback (`server/index.js:7`)
4. **[ARCHITECTURE]** Make frontend WebSocket URL configurable via URL param (`frontend/index.html:63`)
5. **[ARCHITECTURE]** Extract `ExposedByteArrayOutputStream` to a util package (`StreamService.kt:224`)
6. **[FRONTEND]** Defer Blob creation to rAF callback to avoid ~8 wasted Blob allocs/sec (`frontend/index.html:77`)

## Dismissed Findings

- **StateFlow.value lock on hot path** (DISMISSED): `StateFlow.value` is a volatile read in kotlinx.coroutines, not a lock. False positive.
- **YuvImage allocation at P2** (DOWNGRADED to P3): 40 bytes at 24fps is negligible GC pressure.
- **XSS via blob URL** (DISMISSED): `<img>` src cannot execute scripts. The blob URL pattern is safe for image rendering.
- **StreamService coupling** (DISMISSED for hackathon): The transport/capture/encoding coupling is real but appropriate for a hackathon project. Not worth refactoring.
- **State class co-location** (DISMISSED for hackathon): Common Kotlin pattern, not harmful at this scale.

## Existing Code Issues (Informational)

None - this is a greenfield project, all code is new.

## What's Good

- **Correct SDK usage**: All Meta Wearables DAT v0.4.0 API patterns match the official docs
- **Performance-conscious streaming**: Conflated channel, reusable buffers, throttled UI updates, zero-copy ByteString
- **Clean MVVM architecture**: ViewModels expose StateFlow, UI observes, actions flow up through lambdas
- **Stateless relay server**: Pure frame forwarder with backpressure (`bufferedAmount` check), 74 lines
- **Minimal frontend**: No framework, rAF coalescing, proper Blob URL cleanup
- **Good error handling**: CancellationException rethrown, DatResult pattern used correctly

## Review Status
- [ ] All P1s resolved
- [ ] P2s addressed or explicitly deferred
- [ ] P3s documented for future consideration
