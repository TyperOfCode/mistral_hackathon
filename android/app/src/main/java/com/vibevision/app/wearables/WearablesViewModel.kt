package com.vibevision.app.wearables

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.meta.wearable.Wearables
import com.meta.wearable.WearableDevice
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

data class WearablesState(
    val isScanning: Boolean = false,
    val connectedDevice: WearableDevice? = null,
    val error: String? = null
)

class WearablesViewModel : ViewModel() {

    private val _state = MutableStateFlow(WearablesState())
    val state: StateFlow<WearablesState> = _state.asStateFlow()

    init {
        observeDevices()
    }

    private fun observeDevices() {
        viewModelScope.launch {
            try {
                _state.value = _state.value.copy(isScanning = true)
                Wearables.connectedDevices.collect { devices ->
                    _state.value = _state.value.copy(
                        isScanning = false,
                        connectedDevice = devices.firstOrNull(),
                        error = null
                    )
                }
            } catch (e: Exception) {
                _state.value = _state.value.copy(
                    isScanning = false,
                    error = "Device discovery failed: ${e.message}"
                )
            }
        }
    }
}
