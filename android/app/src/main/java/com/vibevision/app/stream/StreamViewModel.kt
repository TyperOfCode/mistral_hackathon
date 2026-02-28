package com.vibevision.app.stream

import androidx.lifecycle.ViewModel
import kotlinx.coroutines.flow.StateFlow

class StreamViewModel : ViewModel() {

    private val streamService = StreamService()

    val state: StateFlow<StreamState> = streamService.state

    fun startStreaming(serverUrl: String) {
        streamService.start(serverUrl)
    }

    fun stopStreaming() {
        streamService.stop()
    }

    override fun onCleared() {
        super.onCleared()
        streamService.destroy()
    }
}
