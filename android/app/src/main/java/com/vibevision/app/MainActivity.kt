package com.vibevision.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewmodel.compose.viewModel
import com.meta.wearable.dat.core.Wearables
import com.meta.wearable.dat.core.types.Permission
import com.meta.wearable.dat.core.types.PermissionStatus
import com.vibevision.app.stream.StreamViewModel
import com.vibevision.app.stream.StreamViewModelFactory
import com.vibevision.app.ui.screens.HomeScreen
import com.vibevision.app.ui.theme.VibeVisionTheme
import com.vibevision.app.wearables.WearablesViewModel

class MainActivity : ComponentActivity() {

    private val bluetoothPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            initSdkAndShow()
        }
    }

    private val wearablePermissionLauncher = registerForActivityResult(
        Wearables.RequestPermissionContract()
    ) { result ->
        val status = result.getOrDefault(PermissionStatus.Denied)
        if (status == PermissionStatus.Granted) {
            showApp()
        } else {
            showApp() // Show anyway, streaming will fail with error
        }
    }

    private lateinit var wearablesViewModel: WearablesViewModel

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        wearablesViewModel = ViewModelProvider(this)[WearablesViewModel::class.java]

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT)
            == PackageManager.PERMISSION_GRANTED
        ) {
            initSdkAndShow()
        } else {
            bluetoothPermissionLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
        }
    }

    private fun initSdkAndShow() {
        Wearables.initialize(this)
        wearablesViewModel.startMonitoring()
        requestWearablePermissionAndShow()
    }

    private fun requestWearablePermissionAndShow() {
        val statusResult = Wearables.checkPermissionStatus(Permission.CAMERA)
        statusResult.onFailure { error, _ ->
            android.util.Log.w("MainActivity", "Permission check failed: ${error.description}")
        }

        if (statusResult.getOrNull() == PermissionStatus.Granted) {
            showApp()
        } else {
            wearablePermissionLauncher.launch(Permission.CAMERA)
        }
    }

    private fun showApp() {
        setContent {
            VibeVisionTheme {
                val streamViewModel: StreamViewModel = viewModel(
                    factory = StreamViewModelFactory(
                        application,
                        wearablesViewModel.deviceSelector
                    )
                )
                val wearablesState by wearablesViewModel.state.collectAsState()
                val streamState by streamViewModel.state.collectAsState()

                HomeScreen(
                    wearablesState = wearablesState,
                    isStreaming = streamState.isStreaming,
                    frameCount = streamState.frameCount,
                    streamError = streamState.error,
                    onStartStreaming = { url -> streamViewModel.startStreaming(url) },
                    onStopStreaming = { streamViewModel.stopStreaming() },
                    onRegister = { Wearables.startRegistration(this@MainActivity) }
                )
            }
        }
    }
}
