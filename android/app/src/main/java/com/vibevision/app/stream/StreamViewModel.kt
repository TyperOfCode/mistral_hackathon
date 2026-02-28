package com.vibevision.app.stream

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.meta.wearable.dat.core.selectors.DeviceSelector
import kotlinx.coroutines.flow.StateFlow

data class StreamState(
    val isStreaming: Boolean = false,
    val frameCount: Long = 0,
    val error: String? = null
)

class StreamViewModel(
    application: Application,
    private val deviceSelector: DeviceSelector
) : AndroidViewModel(application) {

    private val streamService = StreamService(application, deviceSelector, viewModelScope)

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
