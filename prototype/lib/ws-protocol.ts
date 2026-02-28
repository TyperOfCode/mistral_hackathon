import type { Project } from "./project-registry.js";

// Browser -> Server
export type AudioDataMsg = {
  type: "audio_data";
  audio: string; // base64 PCM 16-bit 16kHz mono
};

export type SendToClaudeMsg = {
  type: "send_to_claude";
  text: string;
};

export type ClientMsg = AudioDataMsg | SendToClaudeMsg;

// Server -> Browser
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

export type AgentToolUseMsg = {
  type: "agent_tool_use";
  agentId: string;
  toolName: string;
  toolInput: string;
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

export type ProjectCreatedMsg = {
  type: "project_created";
  project: Project;
};

export type ProjectListMsg = {
  type: "project_list";
  projects: Project[];
};

export type ErrorMsg = {
  type: "error";
  text: string;
};

export type ClaudeResponseDeltaMsg = {
  type: "claude_response_delta";
  text: string;
};

export type ClaudeResponseStatusMsg = {
  type: "claude_response_status";
  status: "started" | "done" | "error" | "aborted";
  prompt?: string;
  error?: string;
};

export type ServerMsg =
  | TranscriptionMsg
  | AgentOutputMsg
  | AgentToolUseMsg
  | AgentStatusMsg
  | OrchestratorMsg
  | ProjectCreatedMsg
  | ProjectListMsg
  | ErrorMsg;
