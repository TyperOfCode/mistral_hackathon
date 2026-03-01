package com.vibevision.app.stream

import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.util.Log
import com.meta.wearable.dat.camera.startStreamSession
import com.meta.wearable.dat.camera.StreamSession
import com.meta.wearable.dat.camera.types.StreamConfiguration
import com.meta.wearable.dat.camera.types.StreamSessionState
import com.meta.wearable.dat.camera.types.VideoFrame
import com.meta.wearable.dat.camera.types.VideoQuality
import com.meta.wearable.dat.core.Wearables
import com.meta.wearable.dat.core.selectors.DeviceSelector
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import java.io.ByteArrayOutputStream
import java.util.concurrent.TimeUnit

class StreamService(
    private val context: Context,
    private val deviceSelector: DeviceSelector,
    private val scope: CoroutineScope
) {

    private val _state = MutableStateFlow(StreamState())
    val state: StateFlow<StreamState> = _state.asStateFlow()

    private var streamJob: Job? = null
    private var webSocket: WebSocket? = null
    private var streamSession: StreamSession? = null

    // Reusable buffers to reduce GC pressure at 24fps
    private var i420Buffer: ByteArray? = null
    private var nv21Buffer: ByteArray? = null
    private val jpegStream = ExposedByteArrayOutputStream(65536)

    // Throttle UI updates to ~2x/sec instead of 24x/sec
    private var localFrameCount = 0L
    private var lastUiUpdateMs = 0L

    fun start(serverUrl: String) {
        if (_state.value.isStreaming) {
            Log.d(TAG, "start() called but already streaming, ignoring")
            return
        }

        val trimmed = serverUrl.trim()
        if (trimmed.isEmpty() || (!trimmed.startsWith("ws://") && !trimmed.startsWith("wss://"))) {
            Log.w(TAG, "Invalid URL rejected: $trimmed")
            _state.update { it.copy(error = "Invalid URL: must start with ws:// or wss://") }
            return
        }

        val request = try {
            Request.Builder().url(trimmed).build()
        } catch (e: IllegalArgumentException) {
            Log.w(TAG, "Malformed URL rejected: $trimmed", e)
            _state.update { it.copy(error = "Malformed URL: ${e.message}") }
            return
        }

        Log.i(TAG, "Connecting to $trimmed")
        _state.update { StreamState(isStreaming = true) }
        localFrameCount = 0L
        lastUiUpdateMs = 0L

        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                Log.i(TAG, "WebSocket connected, sending sender handshake")
                webSocket.send("{\"role\":\"sender\"}")
                startCapture()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.e(TAG, "WebSocket failure, cleaning up", t)
                cleanup(error = "WebSocket error: ${t.message}")
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                Log.i(TAG, "WebSocket closed (code=$code, reason=$reason), cleaning up")
                cleanup()
            }
        })
    }

    private fun startCapture() {
        Log.i(TAG, "Starting camera capture session")
        streamJob = scope.launch {
            try {
                val session = Wearables.startStreamSession(
                    context,
                    deviceSelector,
                    StreamConfiguration(VideoQuality.HIGH, 24)
                )
                streamSession = session
                Log.i(TAG, "Camera stream session started")

                // Monitor session state as child coroutine — auto-cancelled with streamJob
                // Skip the initial STOPPED emission — only react to STOPPED after
                // we've seen the session actually start (STARTING/STARTED/STREAMING)
                launch {
                    var hasStarted = false
                    session.state.collect { sessionState ->
                        Log.d(TAG, "Stream session state: $sessionState (hasStarted=$hasStarted)")
                        if (sessionState != StreamSessionState.STOPPED) {
                            hasStarted = true
                        }
                        if (sessionState == StreamSessionState.STOPPED && hasStarted) {
                            if (_state.value.isStreaming) {
                                Log.i(TAG, "Stream session stopped externally")
                                cleanup()
                            }
                        }
                    }
                }

                // Conflated channel: keeps only the latest frame, drops old ones
                // when encoding falls behind the SDK's frame rate
                val frameChannel = Channel<VideoFrame>(Channel.CONFLATED)

                // Producer: collect frames into channel (never blocks SDK)
                launch {
                    session.videoStream.collect { frame ->
                        frameChannel.trySend(frame)
                    }
                }

                // Consumer: encode and send at its own pace
                launch(Dispatchers.Default) {
                    for (frame in frameChannel) {
                        if (!_state.value.isStreaming) continue

                        // Skip encoding when WebSocket write queue is backed up
                        val ws = webSocket ?: continue
                        if (ws.queueSize() > MAX_WS_QUEUE) {
                            Log.d(TAG, "Skipping frame: WS queue backed up (${ws.queueSize()} bytes)")
                            continue
                        }

                        val jpeg = convertFrameToJpeg(frame)

                        if (jpeg != null) {
                            ws.send(jpeg)
                            localFrameCount++
                            val now = System.currentTimeMillis()
                            if (now - lastUiUpdateMs > 500) {
                                lastUiUpdateMs = now
                                Log.d(TAG, "Frames sent: $localFrameCount")
                                _state.update { it.copy(frameCount = localFrameCount) }
                            }
                        }
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.e(TAG, "Capture error", e)
                cleanup(error = "Capture error: ${e.message}")
            }
        }
    }

    private fun convertFrameToJpeg(frame: VideoFrame): ByteString? {
        if (frame.width <= 0 || frame.height <= 0) {
            Log.w(TAG, "Skipping frame: invalid dimensions ${frame.width}x${frame.height}")
            return null
        }
        if (!frame.buffer.hasRemaining()) {
            Log.w(TAG, "Skipping frame: empty buffer")
            return null
        }
        return try {
            val buffer = frame.buffer
            val needed = buffer.remaining()

            val bytes = i420Buffer?.takeIf { it.size >= needed }
                ?: ByteArray(needed).also { i420Buffer = it }
            val pos = buffer.position()
            buffer.get(bytes, 0, needed)
            buffer.position(pos)

            val ySize = frame.width * frame.height
            val nv21Size = ySize + ySize / 2

            val nv21 = nv21Buffer?.takeIf { it.size >= nv21Size }
                ?: ByteArray(nv21Size).also { nv21Buffer = it }

            // I420 (YUV planar): YYYYYYYY UU VV → NV21 (semi-planar): YYYYYYYY VUVU
            bytes.copyInto(nv21, 0, 0, ySize)
            val uvSize = ySize / 4
            val uOffset = ySize
            val vOffset = ySize + uvSize
            var nv21Offset = ySize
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

            // Center-crop to 16:9 landscape from the portrait frame
            val cropW = frame.width
            val cropH = frame.width * 9 / 16
            val cropTop = (frame.height - cropH) / 2
            val cropRect = Rect(0, cropTop, cropW, cropTop + cropH)

            val yuvImage = YuvImage(nv21, ImageFormat.NV21, frame.width, frame.height, null)
            jpegStream.reset()
            yuvImage.compressToJpeg(cropRect, 80, jpegStream)

            jpegStream.rawBuffer().toByteString(0, jpegStream.rawCount())
        } catch (e: Exception) {
            Log.w(TAG, "Frame conversion failed", e)
            null
        }
    }

    private fun cleanup(error: String? = null) {
        Log.i(TAG, "cleanup() called${error?.let { ", error=$it" } ?: ""}")
        // Cancel coroutine job first to stop frame pipeline before nulling resources
        streamJob?.cancel()
        streamJob = null
        runCatching { streamSession?.close() }
        streamSession = null
        runCatching { webSocket?.close(1000, "Streaming stopped") }
        webSocket = null
        _state.update { it.copy(isStreaming = false, error = error) }
    }

    fun stop() {
        Log.i(TAG, "stop() called by user")
        cleanup()
    }

    companion object {
        private const val TAG = "StreamService"
        private const val MAX_WS_QUEUE = 256L * 1024 // Skip encoding when write queue > 256 KB

        val client: OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MINUTES)
            .build()
    }
}

/** Exposes ByteArrayOutputStream's internal buffer to avoid copying on every frame. */
class ExposedByteArrayOutputStream(size: Int) : ByteArrayOutputStream(size) {
    fun rawBuffer(): ByteArray = buf
    fun rawCount(): Int = count
}
