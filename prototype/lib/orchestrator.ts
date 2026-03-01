import { streamText, type ModelMessage, tool, stepCountIs } from "ai";
import { createMistral } from "@ai-sdk/mistral";
import { z } from "zod";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { AcpClient } from "./acp-client.js";
import { MessageQueue, type QueuedMessage } from "./message-queue.js";

export interface OrchestratorCallbacks {
  onText: (text: string) => void;
  onIoLine: (source: string, text: string) => void;
  onDisplayImage: (url: string, alt: string) => void;
  onRequestSnapshot: () => Promise<string>; // returns base64 JPEG data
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
                  // Always enqueue to orchestrator so it sees agent output
                  this.enqueue(`agent:${name}`, text);
                });

                client.on("tool_call", (info: { name: string; input: string }) => {
                  flushBuffer();
                  this.callbacks.onIoLine(`agent:${name}`, `[tool] ${info.name}: ${truncate(info.input, 200)}`);
                });

                client.on("status", (status: string) => {
                  flushBuffer();
                  this.callbacks.onIoLine(`agent:${name}`, `[status: ${status}]`);
                  const agent = this.agents.get(name);
                  if (agent) agent.status = status;
                  if (status === "completed" || status === "errored") {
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
              this.callbacks.onIoLine("misty", text);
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
              return { displayed: true, url };
            },
          }),
          takeSnapshot: tool({
            description: "Capture a photo from the user's webcam and save it to the sandbox directory. Use this when the user asks to take a picture, photo, snapshot, or wants you to see/use what the camera sees.",
            inputSchema: z.object({
              filename: z.string().optional().describe("Optional filename for the snapshot (e.g. 'photo.jpg'). Defaults to a timestamped name."),
            }),
            execute: async ({ filename }) => {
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
                return { saved: true, path: `snapshots/${safeName}`, size: buffer.length, base64: base64Data };
              } catch (err: any) {
                console.error("[orchestrator] takeSnapshot error:", err);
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
      for await (const chunk of result.textStream) {
        fullText += chunk;
      }

      if (fullText.trim()) {
        this.callbacks.onText(fullText.trim());
        this.callbacks.onIoLine("misty", fullText.trim());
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
