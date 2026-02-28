// VibeVision — client-side app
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

  // --- DOM refs ---
  const video = document.getElementById("webcam");
  const canvas = document.getElementById("canvas");
  const ctx = canvas.getContext("2d");
  const orchestratorBar = document.getElementById("orchestrator-bar");
  const micIndicator = document.getElementById("mic-indicator");
  const transcriptionFinal = document.getElementById("transcription-final");
  const transcriptionPartial = document.getElementById("transcription-partial");
  const agentTerminal = document.getElementById("agent-terminal");
  const agentTerminalHeader = document.getElementById("agent-terminal-header");
  const agentTerminalOutput = document.getElementById("agent-terminal-output");
  const agentList = document.getElementById("agent-list");
  const errorDisplay = document.getElementById("error-display");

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
      case "error":
        showError(msg.text);
        break;
    }
  }

  // --- Transcription ---
  function handleTranscription(msg) {
    if (msg.kind === "partial") {
      transcriptionPartial.textContent = msg.text;
    } else {
      transcriptionFinal.textContent = msg.text;
      transcriptionPartial.textContent = "";

      // Clear final after 8s
      clearTimeout(transcriptionFinalTimeout);
      transcriptionFinalTimeout = setTimeout(() => {
        transcriptionFinal.textContent = "";
      }, 8000);
    }
  }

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
