// Glasstral — client-side app
// Single IO panel: user speech + orchestrator responses + agent output in one stream

(function () {
  "use strict";

  // --- State ---
  let ws = null;
  let audioCtx = null;
  let micStream = null;
  let errorTimeout = null;

  // IO lines — unified stream
  let ioLines = []; // { source, text, ts }
  const MAX_IO_LINES = 200;

  // Transcript state
  let partialBuffer = "";

  // Silence detection state (client-side)
  const SILENCE_DELAY_MS = 1000;
  const COUNTDOWN_SHOW_MS = 500;
  let silenceTimer = null;
  let silenceShowTimer = null;

  // Track unsent user transcript segments
  let unsentTexts = [];

  // --- DOM refs ---
  const micIndicator = document.getElementById("mic-indicator");
  const ioPanel = document.getElementById("io-panel");
  const ioLinesEl = document.getElementById("io-lines");
  const errorDisplay = document.getElementById("error-display");
  const silenceCountdown = document.getElementById("silence-countdown");
  const silenceCountdownBar = document.getElementById("silence-countdown-bar");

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

      const actualRate = audioCtx.sampleRate;
      console.log(`Audio context sample rate: ${actualRate}`);

      await audioCtx.audioWorklet.addModule("/audio-worklet-processor.js");

      const source = audioCtx.createMediaStreamSource(micStream);
      const worklet = new AudioWorkletNode(audioCtx, "pcm-processor");

      worklet.port.onmessage = (e) => {
        if (e.data.type === "audio_chunk") {
          let samples = e.data.samples;

          if (actualRate !== 16000) {
            samples = downsample(samples, actualRate, 16000);
          }

          const pcm16 = float32ToInt16(samples);
          const base64 = arrayBufferToBase64(pcm16.buffer);

          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "audio_data", audio: base64 }));
          }
        }
      };

      source.connect(worklet);
      worklet.connect(audioCtx.destination);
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
      case "io_line":
        handleIoLine(msg);
        break;
      case "error":
        showError(msg.text);
        break;
    }
  }

  // --- IO Line handling ---
  function handleIoLine(msg) {
    appendIoLine(msg.source, msg.text);
  }

  function appendIoLine(source, text) {
    ioLines.push({ source, text, ts: Date.now() });
    if (ioLines.length > MAX_IO_LINES) {
      ioLines = ioLines.slice(-MAX_IO_LINES);
    }
    renderIoLines();
  }

  // --- Transcription ---
  function handleTranscription(msg) {
    if (msg.kind === "partial") {
      partialBuffer += msg.text;
      resetSilenceTimer();
    } else {
      const finalText = msg.text || partialBuffer;
      if (finalText.trim().length > 0) {
        unsentTexts.push(finalText.trim());
      }
      partialBuffer = "";
      resetSilenceTimer();
    }
    renderIoLines();
  }

  function resetSilenceTimer() {
    clearTimeout(silenceTimer);
    clearTimeout(silenceShowTimer);
    silenceCountdown.classList.add("hidden");
    silenceCountdownBar.style.animation = "none";

    const remainingMs = SILENCE_DELAY_MS - COUNTDOWN_SHOW_MS;

    silenceShowTimer = setTimeout(() => {
      silenceCountdown.classList.remove("hidden");
      void silenceCountdownBar.offsetWidth;
      silenceCountdownBar.style.animation = `countdown-shrink ${remainingMs}ms linear forwards`;
    }, COUNTDOWN_SHOW_MS);

    silenceTimer = setTimeout(() => {
      sendBuffered();
    }, SILENCE_DELAY_MS);
  }

  function sendBuffered() {
    clearTimeout(silenceShowTimer);
    clearTimeout(silenceTimer);
    silenceCountdown.classList.add("hidden");
    silenceCountdownBar.style.animation = "none";

    // Collect unsent texts + current partial buffer
    const parts = [...unsentTexts];
    if (partialBuffer.trim().length > 0) {
      parts.push(partialBuffer.trim());
      partialBuffer = "";
    }

    const text = parts.join(" ").trim();
    unsentTexts = [];

    if (text.length === 0) return;

    // Show user message in IO panel
    appendIoLine("user", text);

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "send_text", text }));
    }
  }

  // --- Render IO lines ---
  function renderIoLines() {
    let html = "";

    for (const line of ioLines) {
      const sourceClass = "source-" + line.source.replace(/:/g, "-");
      html += `<div class="io-line ${sourceClass}"><span class="io-source">${escapeHtml(line.source)}</span>${escapeHtml(line.text)}</div>`;
    }

    // Show unsent transcript lines
    for (const text of unsentTexts) {
      html += `<div class="io-line unsent"><span class="io-source">you</span>${escapeHtml(text)}</div>`;
    }

    // Show current partial buffer
    if (partialBuffer.trim().length > 0) {
      html += `<div class="io-line partial"><span class="io-source">you</span>${escapeHtml(partialBuffer)}</div>`;
    }

    ioLinesEl.innerHTML = html;
    ioPanel.scrollTop = ioPanel.scrollHeight;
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
    await initAudio();
  }

  init();
})();
