package com.vibevision.app

import android.Manifest
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.lifecycle.viewmodel.compose.viewModel
import com.vibevision.app.ui.screens.HomeScreen
import com.vibevision.app.ui.theme.VibeVisionTheme
import com.vibevision.app.wearables.WearablesViewModel

class MainActivity : ComponentActivity() {

    private val bluetoothPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            showApp()
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.BLUETOOTH_CONNECT)
            == PackageManager.PERMISSION_GRANTED
        ) {
            showApp()
        } else {
            bluetoothPermissionLauncher.launch(Manifest.permission.BLUETOOTH_CONNECT)
        }
    }

    private fun showApp() {
        setContent {
            VibeVisionTheme {
                val wearablesViewModel: WearablesViewModel = viewModel()

                HomeScreen(
                    wearablesViewModel = wearablesViewModel,
                    isStreaming = false,
                    frameCount = 0L,
                    streamError = null,
                    onStartStreaming = { /* wired in Unit 5 */ },
                    onStopStreaming = { /* wired in Unit 5 */ }
                )
            }
        }
    }
}
