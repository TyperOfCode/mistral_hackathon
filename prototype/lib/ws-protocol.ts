// Browser -> Server
export type AudioDataMsg = {
  type: "audio_data";
  audio: string; // base64 PCM 16-bit 16kHz mono
};

export type SendTextMsg = {
  type: "send_text";
  text: string;
};

export type ClientMsg = AudioDataMsg | SendTextMsg;

// Server -> Browser
export type TranscriptionMsg = {
  type: "transcription";
  kind: "partial" | "final";
  text: string;
};

export type IoLineMsg = {
  type: "io_line";
  source: string; // e.g. "glasstral", "agent:frontend", "system"
  text: string;
};

export type ErrorMsg = {
  type: "error";
  text: string;
};

export type ServerMsg =
  | TranscriptionMsg
  | IoLineMsg
  | ErrorMsg;
