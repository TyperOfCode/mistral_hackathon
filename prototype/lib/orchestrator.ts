import { streamText, CoreMessage, tool } from "ai";
import { createMistral } from "@ai-sdk/mistral";
import { z } from "zod";
import { AgentManager } from "./agent-manager.js";

export interface OrchestratorCallbacks {
  onText: (text: string) => void;
  onSpawnAgent: (agentId: string, task: string) => void;
  onSwitchAgent: (agentId: string) => void;
  onError: (err: Error) => void;
}

export class Orchestrator {
  private mistral;
  private history: CoreMessage[] = [];
  private agentManager: AgentManager;
  private callbacks: OrchestratorCallbacks;

  constructor(
    apiKey: string,
    agentManager: AgentManager,
    callbacks: OrchestratorCallbacks
  ) {
    this.mistral = createMistral({ apiKey });
    this.agentManager = agentManager;
    this.callbacks = callbacks;
  }

  async handleTranscription(text: string): Promise<void> {
    console.log(`[orchestrator] processing: "${text}"`);

    this.history.push({ role: "user", content: text });

    // Keep history manageable
    if (this.history.length > 20) {
      this.history = this.history.slice(-16);
    }

    try {
      const result = streamText({
        model: this.mistral("mistral-large-latest"),
        system: `You are VibeVision, a voice-controlled AI coding assistant. The user speaks commands to you.

Your job: interpret voice commands and take action.

When the user asks you to build, create, fix, or modify code, use the spawnVibeAgent tool with a clear task description.
When the user asks to see or switch to a specific agent, use the switchActiveAgent tool.
For simple questions or status queries, respond with brief text.

Be concise — your responses are shown as brief HUD messages. One sentence max.`,
        messages: this.history,
        tools: {
          spawnVibeAgent: tool({
            description:
              "Spawn a coding agent to work on a task. Use this when the user wants to build, create, fix, or modify code.",
            parameters: z.object({
              task: z
                .string()
                .describe("Clear description of the coding task"),
              workdir: z
                .string()
                .optional()
                .describe("Working directory for the agent"),
            }),
            execute: async ({ task, workdir }) => {
              const agentId = this.agentManager.spawnAgent(task, workdir);
              this.callbacks.onSpawnAgent(agentId, task);
              return { agentId, task, status: "spawned" };
            },
          }),
          switchActiveAgent: tool({
            description:
              "Switch the display to show a specific agent's output. Use when user asks to see a particular agent.",
            parameters: z.object({
              agentId: z.string().describe("The agent ID to switch to"),
            }),
            execute: async ({ agentId }) => {
              const agent = this.agentManager.getAgent(agentId);
              if (!agent) {
                return { error: `Agent ${agentId} not found` };
              }
              this.callbacks.onSwitchAgent(agentId);
              return { agentId, status: agent.status };
            },
          }),
        },
        maxSteps: 3,
      });

      let fullText = "";
      for await (const chunk of result.textStream) {
        fullText += chunk;
      }

      if (fullText.trim()) {
        this.callbacks.onText(fullText.trim());
        this.history.push({ role: "assistant", content: fullText.trim() });
      }
    } catch (err) {
      console.error("[orchestrator] error:", err);
      this.callbacks.onError(
        err instanceof Error ? err : new Error(String(err))
      );
    }
  }
}
