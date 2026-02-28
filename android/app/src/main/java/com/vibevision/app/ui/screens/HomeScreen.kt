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
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.vibevision.app.wearables.WearablesViewModel

@Composable
fun HomeScreen(
    wearablesViewModel: WearablesViewModel,
    isStreaming: Boolean,
    frameCount: Long,
    streamError: String?,
    onStartStreaming: (serverUrl: String) -> Unit,
    onStopStreaming: () -> Unit
) {
    val wearablesState by wearablesViewModel.state.collectAsState()
    var serverUrl by remember { mutableStateOf("ws://10.0.2.2:8080") }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(Color(0xFF0A0A0A))
            .padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        Text(
            text = "VibeVision",
            style = MaterialTheme.typography.headlineLarge,
            color = Color.White
        )

        Spacer(modifier = Modifier.height(32.dp))

        // Connection status
        val glassesStatus = when {
            wearablesState.isScanning -> "Scanning for glasses..."
            wearablesState.connectedDevice != null -> "Glasses connected"
            else -> "No glasses found"
        }
        val statusColor = if (wearablesState.connectedDevice != null) Color(0xFF4ADE80) else Color(0xFFF87171)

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
    }
}
