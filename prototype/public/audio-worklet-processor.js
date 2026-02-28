// AudioWorklet processor: captures PCM audio and posts chunks to main thread
// Runs in AudioWorklet scope — no imports, no DOM access

class PCMProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = [];
    this.targetSamples = 2560; // ~160ms at 16kHz
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;

    const samples = input[0]; // Float32Array, mono channel

    // Accumulate samples
    for (let i = 0; i < samples.length; i++) {
      this.buffer.push(samples[i]);
    }

    // When we have enough, post a chunk
    while (this.buffer.length >= this.targetSamples) {
      const chunk = this.buffer.splice(0, this.targetSamples);
      this.port.postMessage({ type: 'audio_chunk', samples: new Float32Array(chunk) });
    }

    return true;
  }
}

registerProcessor('pcm-processor', PCMProcessor);
