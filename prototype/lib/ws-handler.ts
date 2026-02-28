import WebSocket from "ws";
import { VoxtralClient } from "./voxtral-client.js";
import { Orchestrator } from "./orchestrator.js";
import { AgentManager } from "./agent-manager.js";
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

  // --- Agent Manager events ---
  agentManager.on("output", (agentId: string, line: string) => {
    send({ type: "agent_output", agentId, line });
  });

  agentManager.on(
    "status",
    (agentId: string, status: any, task: string) => {
      send({ type: "agent_status", agentId, status, task });
    }
  );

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
    onError: (err) => {
      send({ type: "error", text: err.message });
    },
  });

  // --- Voxtral STT ---
  const voxtral = new VoxtralClient(apiKey);

  voxtral.on("transcription", (data: { kind: "partial" | "final"; text: string }) => {
    send({ type: "transcription", kind: data.kind, text: data.text });

    // On final transcription, send to orchestrator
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
    setTimeout(() => voxtral.connect(), 2000);
  });

  voxtral.connect();

  // --- Incoming messages from browser ---
  ws.on("message", (data: WebSocket.Data) => {
    try {
      const msg: ClientMsg = JSON.parse(data.toString());
      switch (msg.type) {
        case "audio_data":
          voxtral.sendAudio(msg.audio);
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
    voxtral.close();
    agentManager.killAll();
  });
}
