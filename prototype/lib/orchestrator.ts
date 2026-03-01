import { streamText, type ModelMessage, tool, stepCountIs } from "ai";
import { createMistral } from "@ai-sdk/mistral";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { AcpClient } from "./acp-client.js";
import { MessageQueue, type QueuedMessage } from "./message-queue.js";
import { log } from "./logger.js";

export interface OrchestratorCallbacks {
  onText: (text: string) => void;
  onIoLine: (source: string, text: string) => void;
  onDisplayImage: (url: string, alt: string) => void;
  onRequestSnapshot: () => Promise<string>; // returns base64 JPEG data
  onStatusUpdate: (entity: string, state: string, label?: string) => void;
  onBusyStateChange: (busy: boolean) => void;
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

    return `You are Misty, a voice-controlled AI coding assistant.
You coordinate multiple Vibe coding agents working together in a shared codebase.

Working directory: ./sandbox (all agents share this workspace)

Active agents:
${agentList}

Tools available:
- spawnAgent: Create a new coding agent for a specific task.
- messageAgent: Send follow-up instructions to an existing agent.
- respondToUser: Speak to the user (via TTS).
- displayImage: Show an image on the user's display. Use this when the user asks to see, show, or display an image. The path must be relative to the sandbox directory (e.g. "my-project/screenshot.png"). The file must already exist in the sandbox.
- takeSnapshot: Capture a photo from the user's webcam and save it to the sandbox directory. Use this when the user asks to take a picture, capture a photo, snap a pic, or take a snapshot. You will SEE the captured image as part of the tool result — use what you see to inform your actions. Also use this when the user references what they're looking at or what the camera sees (e.g. "use what you're seeing as inspiration", "look at this and build something like it").

When the user asks to see or display an image, use displayImage with the file path relative to sandbox.
When the user asks to take a photo or snapshot, use takeSnapshot. You can then use displayImage to show the result.
When the user asks you to use what they're seeing/looking at as context or inspiration, use takeSnapshot to capture the scene, then describe what you see in detail when instructing agents.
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
    this.callbacks.onBusyStateChange(true);

    try {
      const messages = this.queue.drain();
      const formatted = this.formatQueuedMessages(messages);

      log("inflow", `processing ${messages.length} queued message(s)`, messages.map(m => ({ source: m.source, content: m.content })));

      this.history.push({ role: "user", content: formatted });

      log("llm_request", "sending to LLM", {
        model: "mistral-large-latest",
        historyLength: this.history.length,
        latestUserMessage: formatted,
      });

      this.callbacks.onStatusUpdate("orchestrator", "thinking", "Misty is thinking...");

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
              log("tool_call", "spawnAgent", { name, task });
              try {
                const client = new AcpClient(name);

                // --- Per-agent chunk buffering (squash by messageId) ---
                let currentMsgId: string | null = null;
                let msgBuffer = "";
                let flushTimer: ReturnType<typeof setTimeout> | null = null;

                const flushBuffer = () => {
                  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
                  if (msgBuffer.trim()) {
                    this.callbacks.onIoLine(`agent:${name}`, msgBuffer.trim());
                  }
                  msgBuffer = "";
                  currentMsgId = null;
                };

                // Wire agent events
                client.on("update", (params: any) => {
                  const update = params.update || params;
                  const sessionUpdate = update.sessionUpdate;
                  const msgId = update._meta?.messageId;
                  const chunkText = update.content?.text || "";

                  // New messageId → flush previous message
                  if (msgId && currentMsgId && msgId !== currentMsgId) {
                    flushBuffer();
                  }

                  if (sessionUpdate === "agent_message_chunk" || sessionUpdate === "user_message_chunk") {
                    currentMsgId = msgId || currentMsgId;
                    msgBuffer += chunkText;
                    // Debounce: flush after 500ms of no new chunks
                    if (flushTimer) clearTimeout(flushTimer);
                    flushTimer = setTimeout(flushBuffer, 500);
                    return;
                  }

                  // Skip protocol noise
                  if (sessionUpdate === "available_commands_update") {
                    return;
                  }

                  // Flush any buffered content before emitting other updates
                  flushBuffer();

                  // For other update types, show text if available
                  const text = params.text || update.text;
                  if (text) {
                    this.callbacks.onIoLine(`agent:${name}`, text);
                  }
                });

                client.on("message", (text: string) => {
                  // Flush buffer first — if buffer matches, skip duplicate display
                  const buffered = msgBuffer.trim();
                  flushBuffer();
                  if (text.trim() !== buffered) {
                    this.callbacks.onIoLine(`agent:${name}`, text);
                  }
                  log("agent_event", `agent:${name} message`, { text: truncate(text, 500) });
                  // Always enqueue to orchestrator so it sees agent output
                  this.enqueue(`agent:${name}`, text);
                });

                client.on("tool_call", (info: { name: string; input: string }) => {
                  flushBuffer();
                  log("agent_event", `agent:${name} tool_call`, { tool: info.name, input: truncate(info.input, 500) });
                  this.callbacks.onIoLine(`agent:${name}`, `[tool] ${info.name}: ${truncate(info.input, 200)}`);
                });

                client.on("status", (status: string) => {
                  flushBuffer();
                  log("agent_event", `agent:${name} status`, { status });
                  this.callbacks.onIoLine(`agent:${name}`, `[status: ${status}]`);
                  const agent = this.agents.get(name);
                  if (agent) agent.status = status;
                  if (status === "completed" || status === "errored") {
                    this.callbacks.onStatusUpdate(`agent:${name}`, status as "completed" | "errored");
                    this.enqueue(`agent:${name}`, `Agent ${name} ${status}.`);
                  }
                });

                client.on("error", (err: Error) => {
                  flushBuffer();
                  this.callbacks.onIoLine(`agent:${name}`, `[error] ${err.message}`);
                });

                await client.initialize();
                const sessionId = await client.createSession(SANDBOX_DIR);
                this.agents.set(name, { client, sessionId, name, task, status: "running" });
                this.callbacks.onStatusUpdate(`agent:${name}`, "working", `${name} is working...`);

                this.callbacks.onIoLine("system", `Spawned agent "${name}": ${task}`);
                log("tool_result", "spawnAgent", { name, status: "spawned", sessionId });

                // Send the initial prompt (don't await — it streams)
                void client.prompt(sessionId, task);

                return { name, status: "spawned", task };
              } catch (err: any) {
                log("tool_result", "spawnAgent error", { name, error: err.message });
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
              log("tool_call", "messageAgent", { name, message });
              const agent = this.agents.get(name);
              if (!agent) {
                const err = { error: `Agent "${name}" not found. Active agents: ${Array.from(this.agents.keys()).join(", ")}` };
                log("tool_result", "messageAgent error", err);
                return err;
              }
              try {
                this.callbacks.onIoLine("system", `Message to ${name}: ${message}`);
                await agent.client.prompt(agent.sessionId, message);
                log("tool_result", "messageAgent", { name, status: "message_sent" });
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
              log("tool_call", "respondToUser", { text });
              this.callbacks.onText(text);
              this.callbacks.onIoLine("misty", text);
              log("outflow", "TTS response", { text });
              return { delivered: true };
            },
          }),
          displayImage: tool({
            description: "Display an image file on the user's screen. The image must exist in the sandbox directory. Use this when the user asks to see, show, or display an image or screenshot.",
            inputSchema: z.object({
              path: z.string().describe("Path to the image file, relative to the sandbox directory (e.g. 'my-project/output.png')"),
              description: z.string().describe("Brief description of what the image shows"),
            }),
            execute: async ({ path: imgPath, description: alt }) => {
              log("tool_call", "displayImage", { path: imgPath, description: alt });
              const fullPath = path.resolve(SANDBOX_DIR, imgPath);

              // Security: ensure the resolved path is within sandbox
              if (!fullPath.startsWith(SANDBOX_DIR)) {
                return { error: "Path must be within the sandbox directory" };
              }

              // Check file exists
              if (!fs.existsSync(fullPath)) {
                return { error: `File not found: ${imgPath}` };
              }

              const url = `/sandbox/${imgPath}`;
              this.callbacks.onDisplayImage(url, alt);
              this.callbacks.onIoLine("misty", `[image: ${alt}]`);
              log("tool_result", "displayImage", { displayed: true, url });
              return { displayed: true, url };
            },
          }),
          takeSnapshot: tool({
            description: "Capture a photo from the user's webcam and save it to the sandbox directory. Use this when the user asks to take a picture, photo, snapshot, or wants you to see/use what the camera sees.",
            inputSchema: z.object({
              filename: z.string().optional().describe("Optional filename for the snapshot (e.g. 'photo.jpg'). Defaults to a timestamped name."),
            }),
            execute: async ({ filename }) => {
              log("tool_call", "takeSnapshot", { filename });
              try {
                this.callbacks.onIoLine("system", "Capturing webcam snapshot...");

                const base64Data = await this.callbacks.onRequestSnapshot();

                // Ensure snapshots directory exists
                const snapshotsDir = path.join(SANDBOX_DIR, "snapshots");
                if (!fs.existsSync(snapshotsDir)) {
                  fs.mkdirSync(snapshotsDir, { recursive: true });
                }

                // Generate filename
                const name = filename || `snapshot-${Date.now()}.jpg`;
                const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_");
                const fullPath = path.join(snapshotsDir, safeName);

                // Decode base64 and write to file
                const buffer = Buffer.from(base64Data, "base64");
                fs.writeFileSync(fullPath, buffer);

                this.callbacks.onIoLine("system", `Snapshot saved: snapshots/${safeName}`);
                log("tool_result", "takeSnapshot", { saved: true, path: `snapshots/${safeName}`, size: buffer.length });
                return { saved: true, path: `snapshots/${safeName}`, size: buffer.length, base64: base64Data };
              } catch (err: any) {
                log("tool_result", "takeSnapshot error", { error: err.message });
                return { error: err.message };
              }
            },
            toModelOutput: ({ output }) => {
              if (output.error) {
                return { type: "text" as const, value: JSON.stringify(output) };
              }
              return {
                type: "content" as const,
                value: [
                  { type: "text" as const, text: `Snapshot saved to ${output.path} (${output.size} bytes). The image is shown below.` },
                  { type: "media" as const, mediaType: "image/jpeg" as const, data: output.base64 },
                ],
              };
            },
          }),
        },
        stopWhen: stepCountIs(5),
      });

      let fullText = "";
      for await (const part of result.fullStream) {
        switch (part.type) {
          case "text-delta":
            if (part.text) fullText += part.text;
            break;
          case "tool-call":
            log("llm_response", "LLM tool_call", {
              toolName: part.toolName,
              args: (part as any).input ?? (part as any).args,
            });
            break;
          case "tool-result":
            log("llm_response", "LLM tool_result", {
              toolName: part.toolName,
              result: (part as any).output ?? (part as any).result,
            });
            break;
          case "error":
            log("system", "LLM stream error", { error: part.error });
            break;
          default:
            break;
        }
      }

      if (fullText.trim()) {
        log("llm_response", "LLM text output", { text: fullText.trim() });
        this.callbacks.onText(fullText.trim());
        this.callbacks.onIoLine("misty", fullText.trim());
      }

      // Persist the full multi-step conversation (tool calls + results) into history
      const steps = await result.steps;
      for (const step of steps) {
        this.history.push(...step.response.messages);
      }
      this.callbacks.onStatusUpdate("orchestrator", "idle");
    } catch (err) {
      this.callbacks.onStatusUpdate("orchestrator", "idle");
      log("system", "orchestrator error", { error: String(err) });
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.processing = false;
      this.callbacks.onBusyStateChange(false);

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
