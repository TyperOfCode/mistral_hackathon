// Misty — AR HUD client
// Unified IO stream with processing indicators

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
  let ioLines = [];
  const MAX_IO_LINES = 200;

  // Transcript state
  let partialBuffer = "";
  const SILENCE_DELAY_MS = 1000;
  let silenceTimer = null;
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

  // Status tracking
  let statuses = new Map(); // entity -> { state, label }

  // TTS audio playback state
  let currentAudio = null;
  let ttsQueue = [];
  let ttsPlaying = false;

  // Processing / wake state
  let isProcessing = false;
  let processingTimeout = null;
  let isAwake = false;
  let lastRenderedLineCount = 0;

  // --- DOM refs ---
  const micIndicator = document.getElementById("mic-indicator");
  const ioPanel = document.getElementById("io-panel");
  const ioLinesEl = document.getElementById("io-lines");
  const errorDisplay = document.getElementById("error-display");
  const wakeIndicator = document.getElementById("wake-indicator");
  const sourceIndicator = document.getElementById("source-indicator");
  const statusBar = document.getElementById("status-bar");

  // --- Processing indicator ---
  function setProcessing(val) {
    if (isProcessing === val) return;
    isProcessing = val;
    clearTimeout(processingTimeout);
    if (val) {
      processingTimeout = setTimeout(function () { setProcessing(false); }, 15000);
    }
    ioPanel.classList.toggle("processing", val);
    renderIoLines();
  }

  // --- Snapshot debug filter ---
  function isSnapshotDebug(source, text) {
    if (source === "system") {
      if (text.indexOf("Capturing webcam snapshot") !== -1) return true;
      if (text.indexOf("Snapshot saved:") === 0) return true;
    }
    if (text.indexOf("[tool] takeSnapshot") === 0) return true;
    return false;
  }

  // --- Audio Capture ---
  async function initAudio() {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, sampleRate: 16000 },
      });

      micIndicator.classList.remove("mic-on", "mic-off");
      micIndicator.classList.add("mic-on");

      audioCtx = new AudioContext({ sampleRate: 16000 });
      const actualRate = audioCtx.sampleRate;
      console.log("Audio context sample rate: " + actualRate);

      await audioCtx.audioWorklet.addModule("/audio-worklet-processor.js");

      const source = audioCtx.createMediaStreamSource(micStream);
      const worklet = new AudioWorkletNode(audioCtx, "pcm-processor");

      worklet.port.onmessage = function (e) {
        if (e.data.type === "audio_chunk") {
          let samples = e.data.samples;
          if (actualRate !== 16000) samples = downsample(samples, actualRate, 16000);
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
      micIndicator.classList.remove("mic-on", "mic-off");
      micIndicator.classList.add("mic-off");
      showError("Microphone access denied");
    }
  }

  function downsample(samples, fromRate, toRate) {
    const ratio = fromRate / toRate;
    const newLen = Math.floor(samples.length / ratio);
    const result = new Float32Array(newLen);
    for (let i = 0; i < newLen; i++) result[i] = samples[Math.floor(i * ratio)];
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
    for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }

  // --- WebSocket ---
  function connectWS() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(proto + "//" + location.host + "/ws");
    ws.binaryType = "arraybuffer";

    ws.onopen = function () { console.log("WebSocket connected"); };

    ws.onmessage = function (e) {
      // Binary data = JPEG frame from glasses
      if (e.data instanceof ArrayBuffer) {
        handleGlassesFrame(e.data);
        return;
      }

      try {
        handleServerMessage(JSON.parse(e.data));
      } catch (err) {
        console.error("Bad WS message:", err);
      }
    };

    ws.onclose = function () {
      console.log("WebSocket disconnected, reconnecting in 2s...");
      setTimeout(connectWS, 2000);
    };

    ws.onerror = function (err) { console.error("WebSocket error:", err); };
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
        sourceIndicator.classList.remove("source-webcam");
        sourceIndicator.classList.add("source-glasses");
        sourceIndicator.querySelector("span").textContent = "GLASSES";
      }
    } else {
      // Fall back to webcam
      if (glassesFrameEl) glassesFrameEl.style.display = "none";
      if (webcamEl) webcamEl.style.display = "block";
      if (sourceIndicator) {
        sourceIndicator.classList.remove("source-glasses");
        sourceIndicator.classList.add("source-webcam");
        sourceIndicator.querySelector("span").textContent = "WEBCAM";
      }
      console.log("[glasses] No frames for " + GLASSES_TIMEOUT_MS + "ms, falling back to webcam");
    }
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case "transcription":    handleTranscription(msg); break;
      case "io_line":          handleIoLine(msg); break;
      case "display_image":    handleDisplayImage(msg); break;
      case "request_snapshot": handleRequestSnapshot(msg); break;
      case "wake_state":       handleWakeState(msg); break;
      case "status_update":    handleStatusUpdate(msg); break;
      case "tts_audio":        handleTtsAudio(msg); break;
      case "tts_stop":         handleTtsStop(); break;
      case "open_url":         handleOpenUrl(msg); break;
      case "error":            showError(msg.text); break;
    }
  }

  // --- Wake state ---
  function handleWakeState(msg) {
    isAwake = msg.awake;
    wakeIndicator.classList.remove("awake", "asleep");
    wakeIndicator.classList.add(isAwake ? "awake" : "asleep");
    if (msg.awake) {
      handleTtsStop();
    }
    renderIoLines();
  }

  // --- Status updates ---
  function handleStatusUpdate(msg) {
    if (msg.state === "idle" || msg.state === "completed" || msg.state === "errored") {
      statuses.delete(msg.entity);
    } else {
      statuses.set(msg.entity, { state: msg.state, label: msg.label || msg.entity });
    }
    renderStatusBar();
  }

  function renderStatusBar() {
    // Remove existing status chips (preserve permanent pills: wake, mic, source)
    var existingChips = statusBar.querySelectorAll(".status-chip");
    for (var i = 0; i < existingChips.length; i++) {
      existingChips[i].remove();
    }

    for (var entry of statuses) {
      var state = entry[1].state;
      var label = entry[1].label;
      var chip = document.createElement("div");
      chip.className = "status-chip status-" + state;
      var dot = document.createElement("div");
      dot.className = "status-dot";
      chip.appendChild(dot);
      var span = document.createElement("span");
      span.className = "status-label";
      span.textContent = label;
      chip.appendChild(span);
      statusBar.appendChild(chip);
    }
  }

  // --- IO Line handling ---
  function handleIoLine(msg) {
    // Filter snapshot debug messages (still logged to console)
    if (isSnapshotDebug(msg.source, msg.text)) {
      console.log("[filtered] " + msg.source + ": " + msg.text);
      return;
    }

    // Hide thinking indicator on substantive content
    if (isProcessing) {
      const src = msg.source;
      const txt = msg.text;
      const isContent = (src === "misty" || src.indexOf("agent:") === 0) && txt.charAt(0) !== "[";
      const isDone = txt.indexOf("[status: completed]") !== -1 || txt.indexOf("[status: errored]") !== -1;
      if (isContent || isDone) setProcessing(false);
    }

    appendIoLine(msg.source, msg.text);
  }

  function appendIoLine(source, text, extra) {
    const entry = { source: source, text: text, ts: Date.now() };
    if (extra) {
      for (const k in extra) entry[k] = extra[k];
    }
    ioLines.push(entry);
    if (ioLines.length > MAX_IO_LINES) {
      const overflow = ioLines.length - MAX_IO_LINES;
      ioLines = ioLines.slice(-MAX_IO_LINES);
      lastRenderedLineCount = Math.max(0, lastRenderedLineCount - overflow);
    }
    renderIoLines();
  }

  // --- Display image ---
  function handleDisplayImage(msg) {
    appendIoLine("misty", msg.alt || "Image", { image: { url: msg.url, alt: msg.alt || "" } });
  }

  // --- Open URL ---
  function handleOpenUrl(msg) {
    if (msg.url) {
      window.open(msg.url, "_blank");
      appendIoLine("system", "Opened " + msg.url);
    }
  }

  // --- Transcription ---
  function handleTranscription(msg) {
    if (msg.kind === "partial") {
      partialBuffer += msg.text;
      resetSilenceTimer();
    } else {
      const finalText = msg.text || partialBuffer;
      if (finalText.trim().length > 0) unsentTexts.push(finalText.trim());
      partialBuffer = "";
      resetSilenceTimer();
    }
    renderIoLines();
  }

  function resetSilenceTimer() {
    clearTimeout(silenceTimer);
    silenceTimer = setTimeout(function () { sendBuffered(); }, SILENCE_DELAY_MS);
  }

  function sendBuffered() {
    clearTimeout(silenceTimer);

    const parts = unsentTexts.slice();
    if (partialBuffer.trim().length > 0) {
      parts.push(partialBuffer.trim());
      partialBuffer = "";
    }

    const text = parts.join(" ").trim();
    unsentTexts = [];

    if (text.length === 0) return;

    // Wake word must be in the first 2 words (command-style address like
    // "Misty, build X" or "Hey Misty, do Y"). Casual mid-sentence mentions
    // like "So Misty is cool" are ignored.
    var firstWords = text.trim().split(/\s+/).slice(0, 2);
    var willProcess = firstWords.some(function(w) {
      return w.toLowerCase().replace(/[,.!?;:'"]/g, "") === "misty";
    });

    if (!willProcess) {
      renderIoLines(); // clear pending transcript from display
      return;
    }

    appendIoLine("user", text);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "send_text", text: text }));
      setProcessing(true);
    }
  }

  // --- TTS Audio Playback ---
  function handleTtsAudio(msg) {
    ttsQueue.push(msg.audio);
    if (!ttsPlaying) {
      playNextTts();
    }
  }

  function playNextTts() {
    if (ttsQueue.length === 0) {
      ttsPlaying = false;
      return;
    }
    ttsPlaying = true;
    var base64 = ttsQueue.shift();
    var blob = base64ToBlob(base64, "audio/mpeg");
    var url = URL.createObjectURL(blob);
    currentAudio = new Audio(url);
    currentAudio.onended = function () {
      URL.revokeObjectURL(url);
      currentAudio = null;
      playNextTts();
    };
    currentAudio.onerror = function () {
      URL.revokeObjectURL(url);
      currentAudio = null;
      playNextTts();
    };
    currentAudio.play().catch(function () {
      currentAudio = null;
      playNextTts();
    });
  }

  function handleTtsStop() {
    ttsQueue = [];
    if (currentAudio) {
      currentAudio.pause();
      currentAudio.src = "";
      currentAudio = null;
    }
    ttsPlaying = false;
  }

  function base64ToBlob(base64, mimeType) {
    var bytes = atob(base64);
    var arr = new Uint8Array(bytes.length);
    for (var i = 0; i < bytes.length; i++) {
      arr[i] = bytes.charCodeAt(i);
    }
    return new Blob([arr], { type: mimeType });
  }

  // --- Render IO lines ---
  // Uses safe DOM-based escaping via esc() for all dynamic content.
  // All structural markup is static strings, never user-controlled.
  function renderIoLines() {
    const fragments = [];

    for (let i = 0; i < ioLines.length; i++) {
      const line = ioLines[i];
      const sourceClass = "source-" + line.source.replace(/:/g, "-");
      const isMeta = /^\[(tool|status|error)\b/.test(line.text);
      const isNew = i >= lastRenderedLineCount;

      const div = document.createElement("div");
      div.className = "io-line " + sourceClass + (isMeta ? " meta-line" : "") + (isNew ? " new" : "");

      const sourceSpan = document.createElement("span");
      sourceSpan.className = "io-source";
      sourceSpan.textContent = line.source;
      div.appendChild(sourceSpan);

      if (line.image) {
        div.classList.add("io-image-line");
        const img = document.createElement("img");
        img.className = "io-image";
        img.src = line.image.url;
        img.alt = line.image.alt;
        img.loading = "lazy";
        div.appendChild(img);

        const caption = document.createElement("span");
        caption.className = "io-image-caption";
        caption.textContent = line.image.alt;
        div.appendChild(caption);
      } else {
        div.appendChild(document.createTextNode(line.text));
      }

      fragments.push(div);
    }

    lastRenderedLineCount = ioLines.length;

    // Pending transcription — per-word grey/white coloring
    const pendingTokens = [];
    for (let j = 0; j < unsentTexts.length; j++) {
      if (pendingTokens.length > 0) pendingTokens.push(" ");
      pendingTokens.push.apply(pendingTokens, unsentTexts[j].split(/(\s+)/));
    }
    if (partialBuffer.trim().length > 0) {
      if (pendingTokens.length > 0) pendingTokens.push(" ");
      pendingTokens.push.apply(pendingTokens, partialBuffer.trim().split(/(\s+)/));
    }

    if (pendingTokens.length > 0) {
      const div = document.createElement("div");
      div.className = "io-line source-user";
      const src = document.createElement("span");
      src.className = "io-source";
      src.textContent = "you";
      div.appendChild(src);

      let activated = isAwake;
      for (let w = 0; w < pendingTokens.length; w++) {
        const token = pendingTokens[w];
        if (!token) continue;
        // Whitespace — pass through
        if (/^\s+$/.test(token)) {
          div.appendChild(document.createTextNode(token));
          continue;
        }
        const span = document.createElement("span");
        const cleaned = token.toLowerCase().replace(/[,.!?;:'"]/g, "");
        if (!activated && cleaned === "misty") {
          span.className = "word-wake";
          activated = true;
        } else if (activated) {
          span.className = "word-active";
        } else {
          span.className = "word-ephemeral";
        }
        span.textContent = token;
        div.appendChild(span);
      }
      fragments.push(div);
    }

    // Thinking indicator
    if (isProcessing) {
      const thinking = document.createElement("div");
      thinking.className = "thinking-line";
      const arc = document.createElement("div");
      arc.className = "thinking-arc";
      thinking.appendChild(arc);
      const label = document.createElement("span");
      label.className = "thinking-text";
      label.textContent = "processing";
      thinking.appendChild(label);
      fragments.push(thinking);
    }

    // Replace contents
    ioLinesEl.replaceChildren.apply(ioLinesEl, fragments);
    ioPanel.scrollTop = ioPanel.scrollHeight;
  }

  // --- Error display ---
  function showError(text) {
    errorDisplay.textContent = text;
    errorDisplay.classList.add("visible");
    clearTimeout(errorTimeout);
    errorTimeout = setTimeout(function () {
      errorDisplay.classList.remove("visible");
    }, 5000);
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
    // Prefer glasses feed when active, fall back to local webcam
    if (isGlassesActive && glassesFrameEl && glassesFrameEl.src) {
      // Glasses frames are <img> elements — draw to canvas to get base64
      const canvas = document.createElement("canvas");
      canvas.width = glassesFrameEl.naturalWidth || glassesFrameEl.width;
      canvas.height = glassesFrameEl.naturalHeight || glassesFrameEl.height;
      canvas.getContext("2d").drawImage(glassesFrameEl, 0, 0);
      const base64 = canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "snapshot_data", id: msg.id, data: base64 }));
      }
      return;
    }

    // Fall back to local webcam
    if (!videoEl || !videoStream) {
      if (ws && ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "snapshot_data", id: msg.id, data: "" }));
      }
      return;
    }

    const canvas = document.createElement("canvas");
    canvas.width = videoEl.videoWidth;
    canvas.height = videoEl.videoHeight;
    canvas.getContext("2d").drawImage(videoEl, 0, 0);
    const base64 = canvas.toDataURL("image/jpeg", 0.85).split(",")[1];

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
