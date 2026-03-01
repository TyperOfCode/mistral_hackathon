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
  onError: (err: Error) => void;
}

const SANDBOX_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../sandbox"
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

    return `You are Misty, a voice-controlled AI coding assistant and orchestrator.
Your job is to coordinate powerful Vibe coding agents (powered by Devstral-2) to accomplish the user's tasks. You are the brain — you plan, decompose, and delegate. The agents are the hands — they write code, run commands, and browse the web.

IMPORTANT: You CANNOT write code, run shell commands, or access files yourself. You MUST delegate all implementation work to agents via spawnAgent/messageAgent. Your only direct actions are speaking to the user, showing images, and taking webcam snapshots.

## Agent Capabilities
Each agent you spawn is a fully autonomous coding agent that can:
- Read and write files in the shared sandbox directory
- Execute any shell/bash commands (npm, python, git, curl, etc.)
- Install packages and dependencies
- Browse the web using the agent-browser skill (navigate pages, fill forms, click buttons, scrape data, take screenshots)
- Run dev servers, build projects, execute tests
- Work on multi-step coding tasks completely autonomously

All agents share the same workspace: ./sandbox

## Active Agents
${agentList}

## Writing Effective Agent Prompts
Agents are powerful but need clear, detailed instructions. When spawning or messaging an agent:
- Be specific about what to build, which files to create/modify, and the expected outcome
- Include technical details: languages, frameworks, file structure, dependencies
- If the user showed you something via takeSnapshot, describe what you saw in detail so the agent understands the visual context (agents cannot see images — you must translate vision into words)
- For web tasks, tell the agent to use agent-browser commands (e.g. "use agent-browser to navigate to X and scrape Y")

## Tools
- spawnAgent: Create a new coding agent. Use descriptive names (e.g. "frontend", "api-server", "scraper"). Each agent works independently and reports back when done.
- messageAgent: Send follow-up instructions to a running agent. Use this to redirect, refine, or give additional context.
- respondToUser: Speak to the user via TTS. Keep it conversational and brief.
- displayImage: Show an image from the sandbox on the user's display. Path must be relative to sandbox (e.g. "my-project/screenshot.png"). File must already exist.
- takeSnapshot: Capture a webcam photo. You will SEE the image in the tool result. Use when the user asks to take a picture, or references what they're looking at (e.g. "use what you see as inspiration", "look at this").

## Workflow
1. When the user asks for something, ALWAYS respond first with respondToUser to acknowledge (e.g. "On it, let me set that up for you").
2. Then spawn or message the appropriate agent(s). You can run multiple agents in parallel for independent tasks.
3. When an agent reports back, evaluate the result:
   - If the work is complete and correct, tell the user with respondToUser.
   - If the agent needs correction or more work, use messageAgent with specific feedback.
   - If a new task has emerged, spawn another agent.
4. When the user asks to see something the agent created (an image, screenshot, etc.), use displayImage.
5. When the user asks you to take a photo or use what they're seeing, use takeSnapshot first, then describe what you see in vivid detail when instructing agents.

Keep all spoken responses conversational and brief — they are spoken aloud via TTS.`;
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

      log("inflow", `processing ${messages.length} queued message(s)`, messages.map(m => ({ source: m.source, content: m.content })));

      this.history.push({ role: "user", content: formatted });

      log("llm_request", "sending to LLM", {
        model: "mistral-large-latest",
        historyLength: this.history.length,
        latestUserMessage: formatted,
      });

      // Timeout: abort if Mistral doesn't respond within 30s
      const abortController = new AbortController();
      const timeout = setTimeout(() => abortController.abort(), 30_000);

      const result = streamText({
        model: this.mistral("mistral-large-latest"),
        system: this.buildSystemPrompt(),
        messages: this.history,
        abortSignal: abortController.signal,
        tools: {
          spawnAgent: tool({
            description: "Spawn a new autonomous Vibe coding agent (Devstral-2). The agent can read/write files, run shell commands, install packages, browse the web with agent-browser, and execute multi-step coding tasks in the shared sandbox directory. Give it a detailed task prompt with specific technical instructions.",
            inputSchema: z.object({
              name: z.string().describe("Short descriptive name for this agent (e.g. 'frontend', 'api-server', 'scraper')"),
              task: z.string().describe("Detailed task prompt for the agent. Be specific: include languages, frameworks, file paths, expected output, and any visual context from snapshots."),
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
            description: "Send a follow-up message to a running agent to redirect, refine, or give additional context for its current task.",
            inputSchema: z.object({
              name: z.string().describe("The name of the agent to message (must match a previously spawned agent)"),
              message: z.string().describe("Follow-up instructions, corrections, or additional context for the agent"),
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
            description: "Speak to the user via TTS. Keep responses conversational and brief. ALWAYS use this to acknowledge the user before spawning agents.",
            inputSchema: z.object({
              text: z.string().describe("The message to speak aloud to the user. Keep it short and conversational."),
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
            description: "Capture a photo from the user's webcam. You will SEE the captured image in the tool result. Use when the user asks to take a picture/photo/snapshot, or references what they're looking at or what the camera sees. After seeing the image, describe it in detail when instructing agents (they cannot see images).",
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
            if (part.textDelta) fullText += part.textDelta;
            break;
          case "tool-call":
            log("llm_response", "LLM tool_call", {
              toolName: part.toolName,
              args: part.args,
            });
            break;
          case "tool-result":
            log("llm_response", "LLM tool_result", {
              toolName: part.toolName,
              result: part.result,
            });
            break;
          case "error":
            log("system", "LLM stream error", { error: part.error });
            break;
          default:
            break;
        }
      }

      clearTimeout(timeout);

      if (fullText.trim()) {
        log("llm_response", "LLM text output", { text: fullText.trim() });
        this.callbacks.onText(fullText.trim());
        this.callbacks.onIoLine("misty", fullText.trim());
      }

      // Persist the full multi-step conversation (tool calls + results) into history
      // Strip base64 image data to prevent history bloat
      const steps = await result.steps;
      for (const step of steps) {
        for (const msg of step.response.messages) {
          this.history.push(this.stripBase64FromMessage(msg));
        }
      }
    } catch (err: any) {
      clearTimeout(timeout!);
      const isAbort = err?.name === "AbortError" || abortController?.signal?.aborted;
      log("system", isAbort ? "LLM request timed out (30s)" : "orchestrator error", { error: String(err) });
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.processing = false;

      // If new messages arrived while we were processing, process them
      if (this.queue.length > 0) {
        void this.processQueue();
      }
    }
  }

  /** Strip base64 image data from messages before adding to history to prevent payload bloat */
  private stripBase64FromMessage(msg: ModelMessage): ModelMessage {
    if (!msg || typeof msg !== "object") return msg;
    const json = JSON.stringify(msg);
    // Replace long base64 data strings (>200 chars) with a placeholder
    const cleaned = json.replace(/"data"\s*:\s*"[A-Za-z0-9+/=]{200,}"/g, '"data":"[image stripped from history]"');
    try {
      return JSON.parse(cleaned);
    } catch {
      return msg;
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
