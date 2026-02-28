// Glasstral — client-side app
// Vanilla JS: webcam, audio capture, WebSocket, HUD rendering

(function () {
  "use strict";

  // --- State ---
  let ws = null;
  let audioCtx = null;
  let micStream = null;
  let agents = {}; // id -> { id, status, task, lines: [] }
  let activeAgentId = null;
  let orchestratorTimeout = null;
  let errorTimeout = null;
  let transcriptionFinalTimeout = null;
  let projects = [];

  // Transcript state
  let partialBuffer = "";            // accumulates text.delta fragments
  let transcriptLines = [];          // { text, ts } completed lines
  const MAX_LINES = 20;
  const FADE_AFTER_MS = 12000;       // start fading after 12s

  // Claude response state
  let claudeResponseText = "";
  let claudeLineIndex = -1; // index into transcriptLines for current streaming response

  // Silence detection state (client-side)
  const SILENCE_DELAY_MS = 1000;
  const COUNTDOWN_SHOW_MS = 500; // show bar after this much silence
  let silenceTimer = null;       // full 1s send timer
  let silenceShowTimer = null;   // 500ms delay before showing bar

  // --- DOM refs ---
  const video = document.getElementById("webcam");
  const canvas = document.getElementById("canvas");
  const ctx = canvas.getContext("2d");
  const orchestratorBar = document.getElementById("orchestrator-bar");
  const micIndicator = document.getElementById("mic-indicator");
  const transcriptPanel = document.getElementById("transcript-panel");
  const transcriptLinesEl = document.getElementById("transcript-lines");
  const agentTerminal = document.getElementById("agent-terminal");
  const agentTerminalHeader = document.getElementById("agent-terminal-header");
  const agentTerminalOutput = document.getElementById("agent-terminal-output");
  const agentList = document.getElementById("agent-list");
  const errorDisplay = document.getElementById("error-display");
  const silenceCountdown = document.getElementById("silence-countdown");
  const silenceCountdownBar = document.getElementById("silence-countdown-bar");

  // --- Webcam ---
  async function initWebcam() {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
      video.srcObject = stream;
      video.play();
      requestAnimationFrame(drawFrame);
    } catch (err) {
      console.error("Webcam error:", err);
      // Still render black canvas
      requestAnimationFrame(drawFrame);
    }
  }

  function drawFrame() {
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;

    if (video.readyState >= 2) {
      // Maintain aspect ratio, cover the canvas
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const cw = canvas.width;
      const ch = canvas.height;
      const scale = Math.max(cw / vw, ch / vh);
      const sw = vw * scale;
      const sh = vh * scale;
      const sx = (cw - sw) / 2;
      const sy = (ch - sh) / 2;
      ctx.drawImage(video, sx, sy, sw, sh);
    } else {
      ctx.fillStyle = "#111";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    requestAnimationFrame(drawFrame);
  }

  // --- Audio Capture ---
  async function initAudio() {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          sampleRate: 16000,
        },
      });

      micIndicator.className = "mic-on";

      audioCtx = new AudioContext({ sampleRate: 16000 });

      // If browser gave us a different sample rate, we'll downsample in the worklet
      const actualRate = audioCtx.sampleRate;
      console.log(`Audio context sample rate: ${actualRate}`);

      await audioCtx.audioWorklet.addModule("/audio-worklet-processor.js");

      const source = audioCtx.createMediaStreamSource(micStream);
      const worklet = new AudioWorkletNode(audioCtx, "pcm-processor");

      worklet.port.onmessage = (e) => {
        if (e.data.type === "audio_chunk") {
          let samples = e.data.samples; // Float32Array

          // Downsample if needed
          if (actualRate !== 16000) {
            samples = downsample(samples, actualRate, 16000);
          }

          // Convert Float32 -> Int16 PCM
          const pcm16 = float32ToInt16(samples);

          // Base64 encode
          const base64 = arrayBufferToBase64(pcm16.buffer);

          // Send over WebSocket
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "audio_data", audio: base64 }));
          }
        }
      };

      source.connect(worklet);
      worklet.connect(audioCtx.destination); // needed to keep worklet alive
    } catch (err) {
      console.error("Mic error:", err);
      micIndicator.className = "mic-off";
      showError("Microphone access denied");
    }
  }

  function downsample(samples, fromRate, toRate) {
    const ratio = fromRate / toRate;
    const newLen = Math.floor(samples.length / ratio);
    const result = new Float32Array(newLen);
    for (let i = 0; i < newLen; i++) {
      result[i] = samples[Math.floor(i * ratio)];
    }
    return result;
  }

  function float32ToInt16(float32) {
    const int16 = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return int16;
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    let binary = "";
    for (let i = 0; i < bytes.length; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
  }

  // --- WebSocket ---
  function connectWS() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws`);

    ws.onopen = () => {
      console.log("WebSocket connected");
    };

    ws.onmessage = (e) => {
      try {
        const msg = JSON.parse(e.data);
        handleServerMessage(msg);
      } catch (err) {
        console.error("Bad WS message:", err);
      }
    };

    ws.onclose = () => {
      console.log("WebSocket disconnected, reconnecting in 2s...");
      setTimeout(connectWS, 2000);
    };

    ws.onerror = (err) => {
      console.error("WebSocket error:", err);
    };
  }

  function handleServerMessage(msg) {
    console.log("[app] <<< server msg:", msg.type, msg.type === "transcription" ? `kind=${msg.kind} text="${msg.text}"` : "", msg.type === "claude_response_status" ? `status=${msg.status}` : "", msg.type === "claude_response_delta" ? `delta="${msg.text?.slice(0,50)}"` : "");
    switch (msg.type) {
      case "transcription":
        handleTranscription(msg);
        break;
      case "agent_output":
        handleAgentOutput(msg);
        break;
      case "agent_status":
        handleAgentStatus(msg);
        break;
      case "orchestrator_message":
        showOrchestrator(msg.text);
        break;
      case "claude_response_status":
        handleClaudeStatus(msg);
        break;
      case "claude_response_delta":
        handleClaudeDelta(msg);
        break;
      case "error":
        showError(msg.text);
        break;
      case "agent_tool_use":
        handleAgentToolUse(msg);
        break;
      case "project_created":
        projects.push(msg.project);
        showOrchestrator("New project: " + msg.project.name);
        break;
      case "project_list":
        projects = msg.projects;
        break;
    }
  }

  // --- Claude Response (inline in transcript) ---
  function handleClaudeStatus(msg) {
    console.log("[app] handleClaudeStatus:", msg.status, msg.prompt ? `prompt="${msg.prompt.slice(0,60)}"` : "", msg.error || "");
    switch (msg.status) {
      case "started":
        cancelSilenceTimer();
        claudeResponseText = "";
        // Add a new assistant line with loading state
        transcriptLines.push({ text: "", ts: Date.now(), sent: true, role: "assistant", loading: true });
        claudeLineIndex = transcriptLines.length - 1;
        if (transcriptLines.length > MAX_LINES) {
          const removed = transcriptLines.length - MAX_LINES;
          transcriptLines = transcriptLines.slice(-MAX_LINES);
          claudeLineIndex = Math.max(0, claudeLineIndex - removed);
        }
        renderTranscript();
        break;
      case "done":
        console.log("[app] claude response done, total length:", claudeResponseText.length);
        claudeLineIndex = -1;
        break;
      case "error":
        console.error("[app] claude error:", msg.error);
        if (claudeLineIndex >= 0 && claudeLineIndex < transcriptLines.length) {
          transcriptLines[claudeLineIndex].text += "\n[error: " + (msg.error || "unknown") + "]";
        }
        claudeLineIndex = -1;
        renderTranscript();
        break;
      case "aborted":
        console.log("[app] claude aborted");
        if (claudeLineIndex >= 0 && claudeLineIndex < transcriptLines.length) {
          transcriptLines[claudeLineIndex].text += " [aborted]";
        }
        claudeLineIndex = -1;
        renderTranscript();
        break;
    }
  }

  function handleClaudeDelta(msg) {
    claudeResponseText += msg.text;
    if (claudeLineIndex >= 0 && claudeLineIndex < transcriptLines.length) {
      transcriptLines[claudeLineIndex].text = claudeResponseText;
      transcriptLines[claudeLineIndex].ts = Date.now();
      transcriptLines[claudeLineIndex].loading = false;
      renderTranscript();
    }
  }

  // --- Transcription ---
  function handleTranscription(msg) {
    console.log("[app] handleTranscription kind=" + msg.kind + " text=\"" + msg.text?.slice(0, 60) + "\"");
    if (msg.kind === "partial") {
      partialBuffer += msg.text;
      // Reset silence timer on every partial — voxtral may never send "final"
      resetSilenceTimer();
    } else {
      const finalText = msg.text || partialBuffer;
      console.log("[app] FINAL transcription: \"" + finalText.trim() + "\"");
      if (finalText.trim().length > 0) {
        transcriptLines.push({ text: finalText.trim(), ts: Date.now(), sent: false });
        if (transcriptLines.length > MAX_LINES) {
          transcriptLines = transcriptLines.slice(-MAX_LINES);
        }
      }
      partialBuffer = "";
      resetSilenceTimer();
    }
    renderTranscript();
  }

  function resetSilenceTimer() {
    console.log("[app] resetSilenceTimer() — starting " + SILENCE_DELAY_MS + "ms timer");
    clearTimeout(silenceTimer);
    clearTimeout(silenceShowTimer);
    silenceCountdown.classList.add("hidden");
    silenceCountdownBar.style.animation = "none";

    const remainingMs = SILENCE_DELAY_MS - COUNTDOWN_SHOW_MS;

    silenceShowTimer = setTimeout(() => {
      console.log("[app] 500ms silence — showing countdown bar (" + remainingMs + "ms animation)");
      silenceCountdown.classList.remove("hidden");
      void silenceCountdownBar.offsetWidth;
      silenceCountdownBar.style.animation = `countdown-shrink ${remainingMs}ms linear forwards`;
    }, COUNTDOWN_SHOW_MS);

    silenceTimer = setTimeout(() => {
      console.log("[app] 1s silence — firing sendBufferedToClaude()");
      sendBufferedToClaude();
    }, SILENCE_DELAY_MS);
  }

  function sendBufferedToClaude() {
    clearTimeout(silenceShowTimer);
    clearTimeout(silenceTimer);
    silenceCountdown.classList.add("hidden");
    silenceCountdownBar.style.animation = "none";

    // Collect: any unsent transcript lines + current partial buffer
    const parts = [];
    for (const line of transcriptLines) {
      if (!line.sent) parts.push(line.text);
    }
    if (partialBuffer.trim().length > 0) {
      parts.push(partialBuffer.trim());
      // Commit partial buffer as a transcript line
      transcriptLines.push({ text: partialBuffer.trim(), ts: Date.now(), sent: true });
      if (transcriptLines.length > MAX_LINES) {
        transcriptLines = transcriptLines.slice(-MAX_LINES);
      }
      partialBuffer = "";
    }

    const text = parts.join(" ").trim();
    console.log("[app] sendBufferedToClaude() — parts:", parts.length, "text:", text.slice(0, 100));

    if (text.length === 0) {
      console.log("[app] sendBufferedToClaude() — nothing to send");
      return;
    }

    // Mark all lines as sent
    for (const line of transcriptLines) {
      line.sent = true;
    }
    renderTranscript();

    if (ws && ws.readyState === WebSocket.OPEN) {
      const payload = JSON.stringify({ type: "send_to_claude", text });
      console.log("[app] >>> ws.send:", payload.slice(0, 150));
      ws.send(payload);
    } else {
      console.error("[app] WS not open! readyState:", ws ? ws.readyState : "null");
    }
  }

  function cancelSilenceTimer() {
    console.log("[app] cancelSilenceTimer()");
    clearTimeout(silenceTimer);
    clearTimeout(silenceShowTimer);
    silenceCountdown.classList.add("hidden");
    silenceCountdownBar.style.animation = "none";
  }

  function renderTranscript() {
    const now = Date.now();
    // Remove lines older than 30s
    transcriptLines = transcriptLines.filter(l => now - l.ts < 30000);

    let html = "";
    for (const line of transcriptLines) {
      const fading = (now - line.ts > FADE_AFTER_MS) ? " fading" : "";
      const unsent = line.sent ? "" : " unsent";
      const assistant = line.role === "assistant" ? " assistant" : "";
      if (line.role === "assistant" && line.loading) {
        html += `<div class="transcript-line assistant"><span class="loading-dots"><span>.</span><span>.</span><span>.</span></span></div>`;
      } else {
        html += `<div class="transcript-line${fading}${unsent}${assistant}">${escapeHtml(line.text)}</div>`;
      }
    }

    // Show current partial buffer as in-progress line
    if (partialBuffer.trim().length > 0) {
      html += `<div class="transcript-line partial">${escapeHtml(partialBuffer)}</div>`;
    }

    transcriptLinesEl.innerHTML = html;
    transcriptPanel.scrollTop = transcriptPanel.scrollHeight;
  }

  // Periodically update fading
  setInterval(renderTranscript, 2000);

  // --- Agent output ---
  function handleAgentOutput(msg) {
    if (!agents[msg.agentId]) {
      agents[msg.agentId] = { id: msg.agentId, status: "running", task: "", lines: [] };
    }
    agents[msg.agentId].lines.push(msg.line);

    // Keep last 200 lines
    if (agents[msg.agentId].lines.length > 200) {
      agents[msg.agentId].lines = agents[msg.agentId].lines.slice(-200);
    }

    // Update terminal if this is the active agent
    if (msg.agentId === activeAgentId) {
      renderTerminal();
    }
  }

  // --- Agent status ---
  function handleAgentStatus(msg) {
    if (!agents[msg.agentId]) {
      agents[msg.agentId] = { id: msg.agentId, status: msg.status, task: msg.task || "", lines: [] };
    } else {
      agents[msg.agentId].status = msg.status;
      if (msg.task) agents[msg.agentId].task = msg.task;
    }

    // Auto-select first agent
    if (!activeAgentId) {
      activeAgentId = msg.agentId;
    }

    renderAgentList();
    renderTerminal();
  }

  // --- Agent tool use ---
  function handleAgentToolUse(msg) {
    if (!agents[msg.agentId]) return;

    let label = msg.toolName;
    try {
      const input = JSON.parse(msg.toolInput);
      if (input.file_path) label += ": " + input.file_path;
      else if (input.command) label += ": " + input.command;
      else if (input.path) label += ": " + input.path;
    } catch {}

    agents[msg.agentId].lines.push("> " + label);

    if (agents[msg.agentId].lines.length > 200) {
      agents[msg.agentId].lines = agents[msg.agentId].lines.slice(-200);
    }

    if (msg.agentId === activeAgentId) {
      renderTerminal();
    }
  }

  // --- Render agent list ---
  function renderAgentList() {
    agentList.innerHTML = "";
    for (const id of Object.keys(agents)) {
      const agent = agents[id];
      const card = document.createElement("div");
      card.className = "agent-card";
      card.onclick = () => {
        activeAgentId = id;
        renderTerminal();
        renderAgentList();
      };

      const isActive = id === activeAgentId;
      if (isActive) {
        card.style.borderLeft = "3px solid #4af";
      }

      card.innerHTML = `
        <div class="agent-card-header">
          <div class="status-dot ${agent.status}"></div>
          <span class="agent-card-id">${agent.id}</span>
        </div>
        <div class="agent-card-task">${escapeHtml(agent.task)}</div>
      `;
      agentList.appendChild(card);
    }
  }

  // --- Render terminal ---
  function renderTerminal() {
    if (!activeAgentId || !agents[activeAgentId]) {
      agentTerminal.classList.add("hidden");
      return;
    }

    agentTerminal.classList.remove("hidden");
    const agent = agents[activeAgentId];
    agentTerminalHeader.textContent = `Agent ${agent.id} [${agent.status}] — ${agent.task}`;

    // Show last 50 lines
    const lines = agent.lines.slice(-50);
    agentTerminalOutput.textContent = lines.join("\n");

    // Auto-scroll
    agentTerminalOutput.scrollTop = agentTerminalOutput.scrollHeight;
  }

  // --- Orchestrator bar ---
  function showOrchestrator(text) {
    orchestratorBar.textContent = text;
    orchestratorBar.classList.remove("hidden");

    clearTimeout(orchestratorTimeout);
    orchestratorTimeout = setTimeout(() => {
      orchestratorBar.classList.add("hidden");
    }, 6000);
  }

  // --- Error display ---
  function showError(text) {
    errorDisplay.textContent = text;
    errorDisplay.classList.remove("hidden");

    clearTimeout(errorTimeout);
    errorTimeout = setTimeout(() => {
      errorDisplay.classList.add("hidden");
    }, 5000);
  }

  function escapeHtml(str) {
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  // --- Init ---
  async function init() {
    connectWS();
    await initWebcam();
    await initAudio();
  }

  init();
})();
