package com.vibevision.app.stream

import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import com.meta.wearable.Wearables
import com.meta.wearable.camera.VideoQuality
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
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

data class StreamState(
    val isStreaming: Boolean = false,
    val frameCount: Long = 0,
    val error: String? = null
)

class StreamService {

    private val _state = MutableStateFlow(StreamState())
    val state: StateFlow<StreamState> = _state.asStateFlow()

    private val scope = CoroutineScope(Dispatchers.IO)
    private var streamJob: Job? = null
    private var webSocket: WebSocket? = null

    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MINUTES) // No read timeout for WebSocket
        .build()

    fun start(serverUrl: String) {
        if (_state.value.isStreaming) return

        _state.value = StreamState(isStreaming = true)

        // Connect WebSocket first, then start camera
        val request = Request.Builder().url(serverUrl).build()

        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                // Register as sender
                webSocket.send("{\"role\":\"sender\"}")
                // Start capturing frames
                startCapture()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                _state.value = _state.value.copy(
                    isStreaming = false,
                    error = "WebSocket error: ${t.message}"
                )
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                _state.value = _state.value.copy(isStreaming = false)
            }
        })
    }

    private fun startCapture() {
        streamJob = scope.launch {
            try {
                val session = Wearables.startStreamSession(VideoQuality.MEDIUM)

                session.videoStream.collect { frame ->
                    if (!_state.value.isStreaming) return@collect

                    val jpeg = convertFrameToJpeg(
                        frame.data,
                        frame.width,
                        frame.height
                    )

                    if (jpeg != null) {
                        webSocket?.send(jpeg.toByteString())
                        _state.value = _state.value.copy(
                            frameCount = _state.value.frameCount + 1
                        )
                    }
                }
            } catch (e: Exception) {
                _state.value = _state.value.copy(
                    isStreaming = false,
                    error = "Capture error: ${e.message}"
                )
            }
        }
    }

    /**
     * Convert I420 frame data to JPEG.
     * Meta SDK provides I420 (YUV420 planar). We convert to NV21 (YUV420 semi-planar)
     * which Android's YuvImage can handle, then compress to JPEG.
     */
    private fun convertFrameToJpeg(data: ByteArray, width: Int, height: Int): ByteArray? {
        return try {
            val nv21 = i420ToNv21(data, width, height)
            val yuvImage = YuvImage(nv21, ImageFormat.NV21, width, height, null)
            val out = ByteArrayOutputStream()
            yuvImage.compressToJpeg(Rect(0, 0, width, height), 50, out)
            out.toByteArray()
        } catch (e: Exception) {
            null
        }
    }

    /**
     * Convert I420 (YUV planar) to NV21 (YUV semi-planar).
     * I420: YYYYYYYY UU VV
     * NV21: YYYYYYYY VUVU
     */
    private fun i420ToNv21(data: ByteArray, width: Int, height: Int): ByteArray {
        val ySize = width * height
        val uvSize = ySize / 4
        val nv21 = ByteArray(ySize + ySize / 2)

        // Copy Y plane
        System.arraycopy(data, 0, nv21, 0, ySize)

        // Interleave U and V planes into VU order
        val uOffset = ySize
        val vOffset = ySize + uvSize
        var nv21Offset = ySize

        for (i in 0 until uvSize) {
            nv21[nv21Offset++] = data[vOffset + i] // V
            nv21[nv21Offset++] = data[uOffset + i] // U
        }

        return nv21
    }

    fun stop() {
        _state.value = _state.value.copy(isStreaming = false)
        streamJob?.cancel()
        streamJob = null
        webSocket?.close(1000, "User stopped streaming")
        webSocket = null
    }

    fun destroy() {
        stop()
        client.dispatcher.executorService.shutdown()
    }
}
