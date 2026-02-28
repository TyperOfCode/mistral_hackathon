package com.vibevision.app.wearables

import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.meta.wearable.dat.core.Wearables
import com.meta.wearable.dat.core.selectors.AutoDeviceSelector
import com.meta.wearable.dat.core.selectors.DeviceSelector
import com.meta.wearable.dat.core.types.DeviceIdentifier
import com.meta.wearable.dat.core.types.RegistrationState
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import android.util.Log
import kotlinx.coroutines.launch

private const val TAG = "WearablesVM"

data class WearablesState(
    val isScanning: Boolean = false,
    val activeDevice: DeviceIdentifier? = null,
    val registrationState: RegistrationState? = null,
    val error: String? = null
)

class WearablesViewModel : ViewModel() {

    val deviceSelector: DeviceSelector = AutoDeviceSelector()

    private val _state = MutableStateFlow(WearablesState())
    val state: StateFlow<WearablesState> = _state.asStateFlow()

    fun startMonitoring() {
        Log.i(TAG, "Starting device monitoring")

        // Track active device via AutoDeviceSelector
        viewModelScope.launch {
            try {
                _state.update { it.copy(isScanning = true) }
                deviceSelector.activeDevice(Wearables.devices).collect { device ->
                    Log.i(TAG, "Device update: ${device ?: "none"}")
                    _state.update { it.copy(
                        isScanning = false,
                        activeDevice = device,
                        error = null
                    ) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Log.e(TAG, "Device discovery failed", e)
                _state.update { it.copy(
                    isScanning = false,
                    error = "Device discovery failed: ${e.message}"
                ) }
            }
        }

        // Track registration state
        viewModelScope.launch {
            try {
                Wearables.registrationState.collect { regState ->
                    Log.d(TAG, "Registration state: $regState")
                    _state.update { it.copy(registrationState = regState) }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) { }
        }
    }
}
