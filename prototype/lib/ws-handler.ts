import WebSocket from "ws";
import { VoxtralClient } from "./voxtral-client.js";
import { Orchestrator } from "./orchestrator.js";
import { AgentManager } from "./agent-manager.js";
import { listProjects } from "./project-registry.js";
import type { ServerMsg, ClientMsg } from "./ws-protocol.js";

export function handleConnection(ws: WebSocket, apiKey: string): void {
  console.log("[ws-handler] new connection");

  const agentManager = new AgentManager();
  let activeAgentId: string | null = null;

  const send = (msg: ServerMsg) => {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  };

  // Send current project list on connect
  send({ type: "project_list", projects: listProjects() });

  // --- Agent Manager events ---
  agentManager.on("output", (agentId: string, line: string) => {
    send({ type: "agent_output", agentId, line });
  });

  agentManager.on(
    "tool_use",
    (agentId: string, toolName: string, toolInput: string) => {
      send({ type: "agent_tool_use", agentId, toolName, toolInput });
    }
  );

  agentManager.on("status", (agentId: string, status: any, task: string) => {
    send({ type: "agent_status", agentId, status, task });
  });

  // --- Orchestrator ---
  const orchestrator = new Orchestrator(apiKey, agentManager, {
    onText: (text) => {
      send({ type: "orchestrator_message", text });
    },
    onSpawnAgent: (agentId, task) => {
      activeAgentId = agentId;
      send({ type: "orchestrator_message", text: `Spawning agent ${agentId}: ${task}` });
    },
    onSwitchAgent: (agentId) => {
      activeAgentId = agentId;
      send({ type: "orchestrator_message", text: `Switched to agent ${agentId}` });
    },
    onProjectCreated: (project) => {
      send({ type: "project_created", project });
    },
    onError: (err) => {
      send({ type: "error", text: err.message });
    },
  });

  // --- Claude Responder ---
  const claudeResponder = new ClaudeResponder();

  claudeResponder.on("start", () => {
    console.log("[ws-handler] claudeResponder emitted 'start'");
  });

  claudeResponder.on("delta", (text: string) => {
    console.log("[ws-handler] claudeResponder delta:", JSON.stringify(text).slice(0, 80));
    send({ type: "claude_response_delta", text });
  });

  claudeResponder.on("done", () => {
    console.log("[ws-handler] claudeResponder done");
    send({ type: "claude_response_status", status: "done" });
  });

  claudeResponder.on("error", (err: Error) => {
    console.error("[ws-handler] claudeResponder error:", err.message);
    send({ type: "claude_response_status", status: "error", error: err.message });
  });

  claudeResponder.on("aborted", () => {
    console.log("[ws-handler] claudeResponder aborted");
    send({ type: "claude_response_status", status: "aborted" });
  });

  // --- Voxtral STT ---
  const voxtral = new VoxtralClient(apiKey);

  voxtral.on("transcription", (data: { kind: "partial" | "final"; text: string }) => {
    send({ type: "transcription", kind: data.kind, text: data.text });

    if (data.kind === "final" && data.text.trim().length > 0) {
      orchestrator.handleTranscription(data.text.trim());
    }
  });

  voxtral.on("error", (err: Error) => {
    console.error("[ws-handler] voxtral error:", err.message);
    send({ type: "error", text: `STT error: ${err.message}` });
  });

  voxtral.on("close", () => {
    console.log("[ws-handler] voxtral closed, reconnecting...");
    setTimeout(() => void voxtral.connect(), 2000);
  });

  void voxtral.connect();

  // --- Incoming messages from browser ---
  ws.on("message", (data: WebSocket.Data) => {
    try {
      const raw = data.toString();
      const msg: ClientMsg = JSON.parse(raw);
      if (msg.type !== "audio_data") {
        console.log("[ws-handler] <<< client msg:", msg.type, msg.type === "send_to_claude" ? `text="${(msg as any).text?.slice(0, 80)}"` : "");
      }
      switch (msg.type) {
        case "audio_data":
          voxtral.sendAudio(msg.audio);
          break;
        case "send_to_claude":
          if (msg.text && msg.text.trim().length > 0) {
            const text = msg.text.trim();
            console.log("[ws-handler] send_to_claude received, text length:", text.length, "text:", text.slice(0, 100));
            console.log("[ws-handler] sending claude_response_status started");
            send({ type: "claude_response_status", status: "started", prompt: text });
            console.log("[ws-handler] calling claudeResponder.send()");
            claudeResponder.send(text);
          } else {
            console.warn("[ws-handler] send_to_claude but text was empty/missing");
          }
          break;
        default:
          console.warn("[ws-handler] unknown message type:", (msg as any).type);
      }
    } catch (e) {
      console.error("[ws-handler] bad message:", e);
    }
  });

  // --- Cleanup ---
  ws.on("close", () => {
    console.log("[ws-handler] connection closed");
    claudeResponder.abort();
    voxtral.close();
    agentManager.killAll();
  });
}
