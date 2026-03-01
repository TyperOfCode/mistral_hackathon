// Browser -> Server
export type AudioDataMsg = {
  type: "audio_data";
  audio: string; // base64 PCM 16-bit 16kHz mono
};

export type SendTextMsg = {
  type: "send_text";
  text: string;
};

export type SnapshotDataMsg = {
  type: "snapshot_data";
  id: string;         // correlates with the request
  data: string;       // base64 JPEG image data
};

export type RegisterMsg = {
  type: "register";
  role: "viewer";
};

export type ClientMsg = AudioDataMsg | SendTextMsg | SnapshotDataMsg | RegisterMsg;

// Server -> Browser
export type TranscriptionMsg = {
  type: "transcription";
  kind: "partial" | "final";
  text: string;
};

export type IoLineMsg = {
  type: "io_line";
  source: string; // e.g. "misty", "agent:frontend", "system"
  text: string;
};

export type ErrorMsg = {
  type: "error";
  text: string;
};

export type WakeStateMsg = {
  type: "wake_state";
  awake: boolean;
};

export type DisplayImageMsg = {
  type: "display_image";
  url: string;   // URL path the browser can fetch (e.g. "/sandbox/project/image.png")
  alt: string;   // description of the image
};

export type RequestSnapshotMsg = {
  type: "request_snapshot";
  id: string;    // unique ID to correlate response
};

export type StatusUpdateMsg = {
  type: "status_update";
  entity: string;     // "orchestrator" | "agent:<name>"
  state: "thinking" | "working" | "idle" | "completed" | "errored";
  label?: string;     // e.g. "Misty is thinking..."
};

export type TtsAudioMsg = {
  type: "tts_audio";
  audio: string;  // base64-encoded MP3
};

export type TtsStopMsg = {
  type: "tts_stop";
};

export type OpenUrlMsg = {
  type: "open_url";
  url: string;   // URL to open in the browser (e.g. "/sandbox/project/index.html")
};

export type ServerMsg =
  | TranscriptionMsg
  | IoLineMsg
  | ErrorMsg
  | WakeStateMsg
  | DisplayImageMsg
  | RequestSnapshotMsg
  | StatusUpdateMsg
  | TtsAudioMsg
  | TtsStopMsg
  | OpenUrlMsg;
