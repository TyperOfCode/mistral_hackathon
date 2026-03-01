// Misty — client-side app
// Single IO panel: user speech + orchestrator responses + agent output in one stream

(function () {
  "use strict";

  // --- State ---
  let ws = null;
  let audioCtx = null;
  let micStream = null;
  let videoStream = null;
  let videoEl = null;
  let errorTimeout = null;

  // IO lines — unified stream
  // Each entry: { source, text, ts } or { source, text, ts, image: { url, alt } }
  let ioLines = [];
  const MAX_IO_LINES = 200;

  // Transcript state
  let partialBuffer = "";

  // Silence detection state (client-side)
  const SILENCE_DELAY_MS = 1500;
  let silenceTimer = null;

  // Track unsent user transcript segments
  let unsentTexts = [];

  // --- Glasses frame state ---
  let glassesFrameEl = null;
  let pendingGlassesFrame = null;
  let displayedGlassesBlobUrl = null;
  let glassesRafScheduled = false;
  let glassesFrameCount = 0;
  let lastGlassesFrameTime = 0;
  const GLASSES_TIMEOUT_MS = 3000; // fall back to webcam after 3s without frames
  let glassesTimeoutTimer = null;
  let isGlassesActive = false;

  // --- DOM refs ---
  const micIndicator = document.getElementById("mic-indicator");
  const ioPanel = document.getElementById("io-panel");
  const ioLinesEl = document.getElementById("io-lines");
  const errorDisplay = document.getElementById("error-display");
  const wakeIndicator = document.getElementById("wake-indicator");
  const sourceIndicator = document.getElementById("source-indicator");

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
    ws.binaryType = "arraybuffer";

    ws.onopen = () => {
      console.log("WebSocket connected");
    };

    ws.onmessage = (e) => {
      // Binary data = JPEG frame from glasses
      if (e.data instanceof ArrayBuffer) {
        handleGlassesFrame(e.data);
        return;
      }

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

  // --- Glasses frame handling ---
  function handleGlassesFrame(data) {
    if (!glassesFrameEl) {
      glassesFrameEl = document.getElementById("glasses-frame");
    }

    // Revoke previous pending blob
    if (pendingGlassesFrame) URL.revokeObjectURL(pendingGlassesFrame);
    pendingGlassesFrame = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
    glassesFrameCount++;
    lastGlassesFrameTime = Date.now();

    if (glassesFrameCount % 100 === 0) {
      console.log("[glasses] Frames received:", glassesFrameCount);
    }

    // Activate glasses mode
    if (!isGlassesActive) {
      setGlassesActive(true);
    }

    // Reset fallback timeout
    clearTimeout(glassesTimeoutTimer);
    glassesTimeoutTimer = setTimeout(() => {
      setGlassesActive(false);
    }, GLASSES_TIMEOUT_MS);

    // Batch rendering to rAF
    if (!glassesRafScheduled) {
      glassesRafScheduled = true;
      requestAnimationFrame(() => {
        glassesRafScheduled = false;
        if (pendingGlassesFrame && glassesFrameEl) {
          if (displayedGlassesBlobUrl) URL.revokeObjectURL(displayedGlassesBlobUrl);
          displayedGlassesBlobUrl = pendingGlassesFrame;
          pendingGlassesFrame = null;
          glassesFrameEl.src = displayedGlassesBlobUrl;
        }
      });
    }
  }

  function setGlassesActive(active) {
    isGlassesActive = active;
    const webcamEl = document.getElementById("webcam");

    if (active) {
      // Show glasses frame, hide webcam
      if (glassesFrameEl) glassesFrameEl.style.display = "block";
      if (webcamEl) webcamEl.style.display = "none";
      if (sourceIndicator) {
        sourceIndicator.className = "source-glasses";
        sourceIndicator.querySelector(".source-label").textContent = "GLASSES";
      }
    } else {
      // Fall back to webcam
      if (glassesFrameEl) glassesFrameEl.style.display = "none";
      if (webcamEl) webcamEl.style.display = "block";
      if (sourceIndicator) {
        sourceIndicator.className = "source-webcam";
        sourceIndicator.querySelector(".source-label").textContent = "WEBCAM";
      }
      console.log("[glasses] No frames for " + GLASSES_TIMEOUT_MS + "ms, falling back to webcam");
    }
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case "transcription":
        handleTranscription(msg);
        break;
      case "io_line":
        handleIoLine(msg);
        break;
      case "display_image":
        handleDisplayImage(msg);
        break;
      case "request_snapshot":
        handleRequestSnapshot(msg);
        break;
      case "wake_state":
        handleWakeState(msg);
        break;
      case "error":
        showError(msg.text);
        break;
    }
  }

  // --- Wake state ---
  function handleWakeState(msg) {
    wakeIndicator.className = msg.awake ? "awake" : "asleep";
  }

  // --- IO Line handling ---
  function handleIoLine(msg) {
    appendIoLine(msg.source, msg.text);
  }

  function appendIoLine(source, text, extra) {
    const entry = { source, text, ts: Date.now() };
    if (extra) Object.assign(entry, extra);
    ioLines.push(entry);
    if (ioLines.length > MAX_IO_LINES) {
      ioLines = ioLines.slice(-MAX_IO_LINES);
    }
    renderIoLines();
  }

  // --- Display image handling ---
  function handleDisplayImage(msg) {
    appendIoLine("misty", msg.alt || "Image", { image: { url: msg.url, alt: msg.alt || "" } });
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
    silenceTimer = setTimeout(() => {
      sendBuffered();
    }, SILENCE_DELAY_MS);
  }

  function sendBuffered() {
    clearTimeout(silenceTimer);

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
      if (line.image) {
        html += `<div class="io-line ${sourceClass} io-image-line"><span class="io-source">${escapeHtml(line.source)}</span><img src="${escapeHtml(line.image.url)}" alt="${escapeHtml(line.image.alt)}" class="io-image" loading="lazy" /><span class="io-image-caption">${escapeHtml(line.image.alt)}</span></div>`;
      } else {
        html += `<div class="io-line ${sourceClass}"><span class="io-source">${escapeHtml(line.source)}</span>${escapeHtml(line.text)}</div>`;
      }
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

  // --- Webcam ---
  async function initWebcam() {
    try {
      videoStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment", width: { ideal: 1280 }, height: { ideal: 720 } },
      });
      videoEl = document.getElementById("webcam");
      videoEl.srcObject = videoStream;
      await videoEl.play();
      console.log("Webcam initialized");
    } catch (err) {
      console.warn("Webcam not available:", err.message);
    }
  }

  function handleRequestSnapshot(msg) {
    if (!videoEl || !videoStream) {
      // No webcam — send error back as empty data
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "snapshot_data", id: msg.id, data: "" }));
      }
      return;
    }

    const canvas = document.createElement("canvas");
    canvas.width = videoEl.videoWidth;
    canvas.height = videoEl.videoHeight;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(videoEl, 0, 0);

    // Convert to JPEG base64 (strip the data:image/jpeg;base64, prefix)
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);
    const base64 = dataUrl.split(",")[1];

    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "snapshot_data", id: msg.id, data: base64 }));
    }
  }

  // --- Init ---
  async function init() {
    connectWS();
    await initAudio();
    await initWebcam();
  }

  init();
})();
