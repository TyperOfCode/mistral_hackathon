import { streamText, type ModelMessage, tool, stepCountIs } from "ai";
import { createMistral } from "@ai-sdk/mistral";
import { z } from "zod";
import path from "path";
import { fileURLToPath } from "url";
import { AcpClient } from "./acp-client.js";
import { MessageQueue, type QueuedMessage } from "./message-queue.js";

export interface OrchestratorCallbacks {
  onText: (text: string) => void;
  onIoLine: (source: string, text: string) => void;
  onError: (err: Error) => void;
}

const SANDBOX_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../sandbox"
);

export class Orchestrator {
  private mistral;
  private history: ModelMessage[] = [];
  private agents = new Map<string, { client: AcpClient; sessionId: string; name: string; task: string; status: string }>();
  private queue: MessageQueue;
  private processing = false;
  private callbacks: OrchestratorCallbacks;

  constructor(apiKey: string, queue: MessageQueue, callbacks: OrchestratorCallbacks) {
    this.mistral = createMistral({ apiKey });
    this.queue = queue;
    this.callbacks = callbacks;

    // Listen for new messages in the queue
    this.queue.on("message", () => {
      void this.processQueue();
    });
  }

  enqueue(source: string, text: string, metadata?: Record<string, any>): void {
    this.queue.enqueue({
      source,
      content: text,
      timestamp: Date.now(),
      metadata,
    });
  }

  private buildSystemPrompt(): string {
    const agentList = this.agents.size > 0
      ? Array.from(this.agents.values())
          .map(a => `- ${a.name} [${a.status}]: ${a.task}`)
          .join("\n")
      : "(none)";

    return `You are Glasstral, a voice-controlled AI coding assistant.
You coordinate multiple Vibe coding agents working together in a shared codebase.

Working directory: ./sandbox (all agents share this workspace)

Active agents:
${agentList}

Use spawnAgent to create a new coding agent for a specific task.
Use messageAgent to send follow-up instructions to an existing agent.
Use respondToUser to speak to the user.

When agents report back, decide if their work is done, if they need further direction, or if another agent should be spawned.

Keep responses conversational and brief — they will be spoken aloud via TTS.`;
  }

  private formatQueuedMessages(messages: QueuedMessage[]): string {
    return messages
      .map(m => `[${m.source}] ${m.content}`)
      .join("\n");
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return;
    if (this.queue.length === 0) return;

    this.processing = true;

    try {
      const messages = this.queue.drain();
      const formatted = this.formatQueuedMessages(messages);

      console.log(`[orchestrator] processing ${messages.length} queued message(s)`);

      this.history.push({ role: "user", content: formatted });

      if (this.history.length > 20) {
        this.history = this.history.slice(-16);
      }

      const result = streamText({
        model: this.mistral("mistral-large-latest"),
        system: this.buildSystemPrompt(),
        messages: this.history,
        tools: {
          spawnAgent: tool({
            description: "Spawn a new Vibe coding agent to work on a specific task in the shared sandbox directory.",
            inputSchema: z.object({
              name: z.string().describe("Short name for this agent (e.g. 'frontend', 'api-server', 'database')"),
              task: z.string().describe("Detailed task prompt for the coding agent"),
            }),
            execute: async ({ name, task }) => {
              try {
                const client = new AcpClient(name);

                // Wire agent events
                client.on("update", (params: any) => {
                  const text = params.text || JSON.stringify(params);
                  this.callbacks.onIoLine(`agent:${name}`, text);
                });

                client.on("message", (text: string) => {
                  this.callbacks.onIoLine(`agent:${name}`, text);
                  // Enqueue agent messages for orchestrator to process
                  this.enqueue(`agent:${name}`, text);
                });

                client.on("tool_call", (info: { name: string; input: string }) => {
                  this.callbacks.onIoLine(`agent:${name}`, `[tool] ${info.name}: ${truncate(info.input, 200)}`);
                });

                client.on("status", (status: string) => {
                  this.callbacks.onIoLine(`agent:${name}`, `[status: ${status}]`);
                  const agent = this.agents.get(name);
                  if (agent) agent.status = status;
                  if (status === "completed" || status === "errored") {
                    this.enqueue(`agent:${name}`, `Agent ${name} ${status}.`);
                  }
                });

                client.on("error", (err: Error) => {
                  this.callbacks.onIoLine(`agent:${name}`, `[error] ${err.message}`);
                });

                await client.initialize();
                const sessionId = await client.createSession(SANDBOX_DIR);
                this.agents.set(name, { client, sessionId, name, task, status: "running" });

                this.callbacks.onIoLine("system", `Spawned agent "${name}": ${task}`);

                // Send the initial prompt (don't await — it streams)
                void client.prompt(sessionId, task);

                return { name, status: "spawned", task };
              } catch (err: any) {
                console.error(`[orchestrator] spawnAgent error:`, err);
                return { error: err.message };
              }
            },
          }),
          messageAgent: tool({
            description: "Send a follow-up message to an existing agent.",
            inputSchema: z.object({
              name: z.string().describe("The name of the agent to message"),
              message: z.string().describe("The follow-up message to send"),
            }),
            execute: async ({ name, message }) => {
              const agent = this.agents.get(name);
              if (!agent) {
                return { error: `Agent "${name}" not found. Active agents: ${Array.from(this.agents.keys()).join(", ")}` };
              }
              try {
                this.callbacks.onIoLine("system", `Message to ${name}: ${message}`);
                await agent.client.prompt(agent.sessionId, message);
                return { name, status: "message_sent" };
              } catch (err: any) {
                return { error: err.message };
              }
            },
          }),
          respondToUser: tool({
            description: "Send a spoken response to the user. This will be spoken aloud via TTS.",
            inputSchema: z.object({
              text: z.string().describe("The message to speak to the user"),
            }),
            execute: async ({ text }) => {
              this.callbacks.onText(text);
              this.callbacks.onIoLine("glasstral", text);
              return { delivered: true };
            },
          }),
        },
        stopWhen: stepCountIs(5),
      });

      let fullText = "";
      for await (const chunk of result.textStream) {
        fullText += chunk;
      }

      if (fullText.trim()) {
        this.callbacks.onText(fullText.trim());
        this.callbacks.onIoLine("glasstral", fullText.trim());
        this.history.push({ role: "assistant", content: fullText.trim() });
      }
    } catch (err) {
      console.error("[orchestrator] error:", err);
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.processing = false;

      // If new messages arrived while we were processing, process them
      if (this.queue.length > 0) {
        void this.processQueue();
      }
    }
  }

  closeAll(): void {
    for (const [name, agent] of this.agents) {
      console.log(`[orchestrator] closing agent "${name}"`);
      agent.client.close();
    }
    this.agents.clear();
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "..." : s;
}
