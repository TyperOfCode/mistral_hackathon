// Browser → Server
export type AudioDataMsg = {
  type: "audio_data";
  audio: string; // base64 PCM 16-bit 16kHz mono
};

export type ClientMsg = AudioDataMsg;

// Server → Browser
export type TranscriptionMsg = {
  type: "transcription";
  kind: "partial" | "final";
  text: string;
};

export type AgentOutputMsg = {
  type: "agent_output";
  agentId: string;
  line: string;
};

export type AgentStatusMsg = {
  type: "agent_status";
  agentId: string;
  status: "spawned" | "running" | "completed" | "errored";
  task?: string;
};

export type OrchestratorMsg = {
  type: "orchestrator_message";
  text: string;
};

export type ErrorMsg = {
  type: "error";
  text: string;
};

export type ServerMsg =
  | TranscriptionMsg
  | AgentOutputMsg
  | AgentStatusMsg
  | OrchestratorMsg
  | ErrorMsg;
