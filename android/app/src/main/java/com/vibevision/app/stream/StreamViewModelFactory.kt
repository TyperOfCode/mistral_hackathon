package com.vibevision.app.stream

import android.app.Application
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import com.meta.wearable.dat.core.selectors.DeviceSelector

class StreamViewModelFactory(
    private val application: Application,
    private val deviceSelector: DeviceSelector
) : ViewModelProvider.Factory {
    @Suppress("UNCHECKED_CAST")
    override fun <T : ViewModel> create(modelClass: Class<T>): T {
        return StreamViewModel(application, deviceSelector) as T
    }
}
