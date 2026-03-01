package com.vibevision.app.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.meta.wearable.dat.core.types.RegistrationState
import com.vibevision.app.BuildConfig
import com.vibevision.app.wearables.WearablesState

@Composable
fun HomeScreen(
    wearablesState: WearablesState,
    isStreaming: Boolean,
    frameCount: Long,
    streamError: String?,
    onStartStreaming: (serverUrl: String) -> Unit,
    onStopStreaming: () -> Unit,
    onRegister: () -> Unit
) {
    var serverUrl by remember { mutableStateOf("ws://localhost:3000/ws") }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF0A0A0A))
            .padding(24.dp),
        verticalArrangement = Arrangement.Top,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Text(
            text = "VibeVision",
            style = MaterialTheme.typography.headlineLarge,
            color = Color.White
        )

        Spacer(modifier = Modifier.height(32.dp))

        // Registration status
        val needsRegistration = wearablesState.registrationState != null &&
            wearablesState.registrationState !is RegistrationState.Registered

        if (needsRegistration) {
            Text(
                text = "Not registered with Meta AI app",
                color = Color(0xFFFACC15),
                fontSize = 14.sp
            )
            Spacer(modifier = Modifier.height(8.dp))
            OutlinedButton(onClick = onRegister) {
                Text("Register Device", color = Color.White)
            }
            Spacer(modifier = Modifier.height(16.dp))
        }

        // Connection status
        val glassesStatus = when {
            wearablesState.isScanning -> "Scanning for glasses..."
            wearablesState.activeDevice != null -> "Glasses connected"
            else -> "No glasses found"
        }
        val statusColor = if (wearablesState.activeDevice != null) Color(0xFF4ADE80) else Color(0xFFF87171)

        Text(
            text = glassesStatus,
            color = statusColor,
            fontSize = 16.sp
        )

        Spacer(modifier = Modifier.height(24.dp))

        // Server URL input
        OutlinedTextField(
            value = serverUrl,
            onValueChange = { serverUrl = it },
            label = { Text("Server URL") },
            modifier = Modifier.fillMaxWidth(),
            singleLine = true
        )

        Spacer(modifier = Modifier.height(16.dp))

        // Start/Stop button
        Button(
            onClick = {
                if (isStreaming) onStopStreaming() else onStartStreaming(serverUrl)
            },
            modifier = Modifier.fillMaxWidth(),
            colors = ButtonDefaults.buttonColors(
                containerColor = if (isStreaming) Color(0xFFF87171) else Color(0xFF4ADE80)
            )
        ) {
            Text(
                text = if (isStreaming) "Stop Streaming" else "Start Streaming",
                color = Color.Black
            )
        }

        Spacer(modifier = Modifier.height(16.dp))

        // Frame count
        if (isStreaming) {
            Text(
                text = "Frames sent: $frameCount",
                color = Color(0xFFAAAAAA),
                fontSize = 14.sp
            )
        }

        // Error display
        val error = wearablesState.error ?: streamError
        if (error != null) {
            Spacer(modifier = Modifier.height(16.dp))
            Text(
                text = error,
                color = Color(0xFFF87171),
                fontSize = 14.sp
            )
        }

        Spacer(modifier = Modifier.weight(1f))

        Text(
            text = "v${BuildConfig.VERSION_DISPLAY}",
            color = Color(0xFF888888),
            fontSize = 14.sp
        )
    }
}
