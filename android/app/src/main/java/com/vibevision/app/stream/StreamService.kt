package com.vibevision.app.stream

import android.content.Context
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import com.meta.wearable.dat.camera.startStreamSession
import com.meta.wearable.dat.camera.StreamSession
import com.meta.wearable.dat.camera.types.StreamConfiguration
import com.meta.wearable.dat.camera.types.VideoFrame
import com.meta.wearable.dat.camera.types.VideoQuality
import com.meta.wearable.dat.core.Wearables
import com.meta.wearable.dat.core.selectors.DeviceSelector
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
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
import okio.ByteString.Companion.toByteString
import java.io.ByteArrayOutputStream
import java.util.concurrent.TimeUnit

data class StreamState(
    val isStreaming: Boolean = false,
    val frameCount: Long = 0,
    val error: String? = null
)

class StreamService(
    private val context: Context,
    private val deviceSelector: DeviceSelector
) {

    private val _state = MutableStateFlow(StreamState())
    val state: StateFlow<StreamState> = _state.asStateFlow()

    private val supervisorJob = SupervisorJob()
    private val scope = CoroutineScope(Dispatchers.IO + supervisorJob)
    private var streamJob: Job? = null
    private var stateJob: Job? = null
    private var webSocket: WebSocket? = null
    private var streamSession: StreamSession? = null

    private val client = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MINUTES)
        .build()

    fun start(serverUrl: String) {
        if (_state.value.isStreaming) return

        _state.update { StreamState(isStreaming = true) }

        val request = Request.Builder().url(serverUrl).build()

        webSocket = client.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                webSocket.send("{\"role\":\"sender\"}")
                startCapture()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                _state.update { it.copy(
                    isStreaming = false,
                    error = "WebSocket error: ${t.message}"
                ) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                _state.update { it.copy(isStreaming = false) }
            }
        })
    }

    private fun startCapture() {
        streamJob = scope.launch {
            try {
                val session = Wearables.startStreamSession(
                    context,
                    deviceSelector,
                    StreamConfiguration(VideoQuality.MEDIUM, 24)
                )
                streamSession = session

                // Monitor session state
                stateJob = scope.launch {
                    session.state.collect { sessionState ->
                        // Clean up if session closes unexpectedly
                        if (sessionState.name == "CLOSED" || sessionState.name == "STOPPED") {
                            if (_state.value.isStreaming) {
                                _state.update { it.copy(isStreaming = false) }
                            }
                        }
                    }
                }

                session.videoStream.collect { frame ->
                    if (!_state.value.isStreaming) return@collect

                    val jpeg = convertFrameToJpeg(frame)

                    if (jpeg != null) {
                        webSocket?.send(jpeg.toByteString())
                        _state.update { it.copy(frameCount = it.frameCount + 1) }
                    }
                }
            } catch (e: Exception) {
                _state.update { it.copy(
                    isStreaming = false,
                    error = "Capture error: ${e.message}"
                ) }
            }
        }
    }

    private fun convertFrameToJpeg(frame: VideoFrame): ByteArray? {
        return try {
            val buffer = frame.buffer
            val bytes = ByteArray(buffer.remaining())
            val pos = buffer.position()
            buffer.get(bytes)
            buffer.position(pos)

            val nv21 = i420ToNv21(bytes, frame.width, frame.height)
            val yuvImage = YuvImage(nv21, ImageFormat.NV21, frame.width, frame.height, null)
            val out = ByteArrayOutputStream()
            yuvImage.compressToJpeg(Rect(0, 0, frame.width, frame.height), 50, out)
            out.toByteArray()
        } catch (e: Exception) {
            null
        }
    }

    /**
     * I420 (YUV planar): YYYYYYYY UU VV
     * NV21 (YUV semi-planar): YYYYYYYY VUVU
     */
    private fun i420ToNv21(data: ByteArray, width: Int, height: Int): ByteArray {
        val ySize = width * height
        val uvSize = ySize / 4
        val nv21 = ByteArray(ySize + ySize / 2)

        System.arraycopy(data, 0, nv21, 0, ySize)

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
        _state.update { it.copy(isStreaming = false) }
        stateJob?.cancel()
        stateJob = null
        streamJob?.cancel()
        streamJob = null
        streamSession?.close()
        streamSession = null
        webSocket?.close(1000, "User stopped streaming")
        webSocket = null
    }

    fun destroy() {
        stop()
        supervisorJob.cancel()
        client.dispatcher.executorService.shutdown()
    }
}
