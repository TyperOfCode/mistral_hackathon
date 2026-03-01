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
  "../../sandbox"
);

export class Orchestrator {
  private mistral;
  private history: ModelMessage[] = [];
  private agents = new Map<string, { client: AcpClient; sessionId: string; name: string; task: string; status: string }>();
  private agentCompletionResolvers = new Map<string, Array<(status: string) => void>>();
  private queue: MessageQueue;
  private processing = false;
  private closed = false;
  private resetAbortTimeout: (() => void) | null = null; // shared with waitForAgent
  private pendingSnapshotImage: string | null = null; // base64 image awaiting injection as user message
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
You coordinate Vibe coding agents (Devstral-2) to accomplish the user's tasks. You are the brain that plans and delegates. The agents are the hands that write code and run commands.

IMPORTANT: You CANNOT write code, run shell commands, or access files yourself. You MUST delegate all implementation work to agents via spawnAgent/messageAgent.

## SPEED IS EVERYTHING
- Respond to the user IMMEDIATELY with respondToUser — even a quick "On it!" BEFORE you've figured out the full plan. The user is watching a blank screen otherwise.
- Call respondToUser and spawnAgent in the SAME step — don't overthink, acknowledge and act simultaneously.
- Keep your task prompts SHORT (1-2 sentences max). Agents automatically receive the full conversation history, so they already know what the user asked for. Just tell them what to do, e.g. "Build the React todo app the user described" or "Add dark mode to the existing project".
- You CAN see images returned by takeSnapshot. When the user asks you to look at something, use takeSnapshot then describe what you see.

## Agent Capabilities
Each agent is a fully autonomous coding agent that can:
- Read/write files in the shared sandbox directory
- Execute shell commands (npm, python, git, curl, etc.)
- Install packages, run dev servers, build, test
- Browse the web using agent-browser (navigate, fill forms, click, scrape, screenshot)

All agents share the same workspace: ./sandbox

## Active Agents
${agentList}

## Tools
- spawnAgent: Create a new agent with a short name + brief task command. Agents automatically get the chat history for context — no need to repeat what the user said.
- messageAgent: Send a follow-up to a running agent.
- waitForAgent: Block until an agent finishes. Use for sequential dependencies.
- respondToUser: Speak to the user via TTS. Use EARLY and OFTEN. Update them on progress — never leave them in silence.
- displayImage: Show an image from sandbox on the user's display.
- takeSnapshot: Capture a webcam photo, save it, AND display it to the user (all in one step — do NOT call displayImage after). After capturing, just acknowledge — the image will be delivered to you in the next step for analysis. ONLY use when the user explicitly asks.

## Workflow
1. IMMEDIATELY call respondToUser to acknowledge ("Got it, spinning that up now!") AND spawnAgent in the same step. Speed matters more than a perfect plan.
2. Run multiple agents in parallel for independent tasks.
3. Use waitForAgent for sequential dependencies.
4. When agents report back, tell the user the result with respondToUser RIGHT AWAY.
5. If something needs correction, messageAgent with specific feedback.
6. NEVER guess file paths — wait for agent to confirm.
7. For snapshots: takeSnapshot captures AND displays to the user in one step. NEVER call displayImage after takeSnapshot — the image is already shown. After capturing, just acknowledge ("Got it, let me look..."). The image will arrive in the next message — THEN describe what you see using respondToUser.

## Communication Style
- Keep spoken responses SHORT — they are spoken aloud via TTS.
- Be proactive with updates: "I've got an agent working on that, should be ready soon" is better than silence.
- Relay agent progress: "The frontend is coming along, just finishing up the styling."
- Celebrate completion: "All done! Your app is ready to go."`;
  }

  /** Build a condensed chat transcript for agent context */
  private buildChatContext(): string {
    const lines: string[] = [];
    for (const msg of this.history) {
      if (msg.role === "user" && typeof msg.content === "string") {
        lines.push(`[user] ${msg.content}`);
      } else if (msg.role === "assistant" && typeof msg.content === "string") {
        lines.push(`[assistant] ${msg.content}`);
      }
    }
    // Cap at last 50 lines to avoid bloating the prompt
    const recent = lines.slice(-50);
    return recent.join("\n");
  }

  private formatQueuedMessages(messages: QueuedMessage[]): string {
    return messages
      .map(m => `[${m.source}] ${m.content}`)
      .join("\n");
  }

  private async processQueue(): Promise<void> {
    if (this.closed) return;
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

      // Sliding timeout: abort if no stream activity for 30s.
      // Resets on every stream event so long-running tools (waitForAgent) don't get killed.
      const abortController = new AbortController();
      let timeout = setTimeout(() => abortController.abort(), 30_000);
      const resetTimeout = () => {
        clearTimeout(timeout);
        timeout = setTimeout(() => abortController.abort(), 30_000);
      };
      this.resetAbortTimeout = resetTimeout;

      const result = streamText({
        model: this.mistral("mistral-large-latest"),
        system: this.buildSystemPrompt(),
        messages: this.history,
        abortSignal: abortController.signal,
        tools: {
          spawnAgent: tool({
            description: "Spawn a new autonomous Vibe coding agent (Devstral-2). The agent automatically receives the full conversation history so it already knows what the user wants. Just give it a short task command (1-2 sentences).",
            inputSchema: z.object({
              name: z.string().describe("Short descriptive name for this agent (e.g. 'frontend', 'api-server', 'scraper')"),
              task: z.string().describe("Brief task command for the agent (1-2 sentences). The agent already has the full chat context, so no need to repeat details."),
            }),
            execute: async ({ name: requestedName, task }) => {
              // Auto-suffix if an agent with this name already exists
              let name = requestedName;
              if (this.agents.has(name)) {
                let counter = 2;
                while (this.agents.has(`${requestedName}_${counter}`)) counter++;
                name = `${requestedName}_${counter}`;
              }
              log("tool_call", "spawnAgent", { requestedName, name, task });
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
                    // Drain completion resolvers
                    const resolvers = this.agentCompletionResolvers.get(name);
                    if (resolvers) {
                      for (const resolve of resolvers) resolve(status);
                      this.agentCompletionResolvers.delete(name);
                    }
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

                // Build the full prompt: chat context + agent preamble + task
                const chatContext = this.buildChatContext();
                const agentPrompt = `## Conversation Context
Here is the conversation between the user and the orchestrator (Misty) so far. This gives you full context on what the user wants:

${chatContext}

## Your Task
${task}

## Important Guidelines
- You have full context from the conversation above — get started immediately.
- Send progress updates frequently. After completing each significant step, briefly say what you did and what you're doing next (e.g. "Created the project structure, now installing dependencies...").
- Don't go silent for long stretches — the user is watching live and needs to see progress.
- Work in the shared sandbox directory.`;

                // Send the initial prompt (don't await — it streams)
                void client.prompt(sessionId, agentPrompt);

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
            description: "Capture a photo from the user's webcam, save it to the sandbox, and display it on the user's screen. The image is AUTOMATICALLY shown to the user — do NOT call displayImage afterwards. After capturing, just acknowledge the snapshot — the image will be sent to you in the next step for analysis. ONLY use when the user explicitly asks.",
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

                // Display the snapshot to the user
                const url = `/sandbox/snapshots/${safeName}`;
                this.callbacks.onDisplayImage(url, `Webcam snapshot: ${safeName}`);

                this.callbacks.onIoLine("system", `Snapshot saved: snapshots/${safeName}`);
                log("tool_result", "takeSnapshot", { saved: true, path: `snapshots/${safeName}`, size: buffer.length });
                // Store base64 for injection as a user message after this streaming round
                // (tool results get JSON-stringified by the Mistral provider, so images must go through user messages)
                this.pendingSnapshotImage = base64Data;
                return { saved: true, path: `snapshots/${safeName}`, size: buffer.length, alreadyDisplayed: true };
              } catch (err: any) {
                log("tool_result", "takeSnapshot error", { error: err.message });
                return { error: err.message };
              }
            },
            toModelOutput: ({ output }) => {
              if (output.error) {
                return { type: "json" as const, value: output };
              }
              // Return text-only — the actual image will be injected as a user message
              // in the next round (the Mistral provider JSON-stringifies tool result
              // content, so images in tool results are never actually seen by the model).
              return {
                type: "text" as const,
                value: `Snapshot saved to ${output.path} (${output.size} bytes) and displayed to the user. Do NOT call displayImage. The image is being prepared for your analysis — just acknowledge the capture via respondToUser, do NOT describe the image yet.`,
              };
            },
          }),
          waitForAgent: tool({
            description: "Wait for a running agent to finish before continuing. Use when the next task depends on this agent's output (e.g. wait for the backend agent to finish before spawning the frontend agent that integrates with it).",
            inputSchema: z.object({
              name: z.string().describe("The name of the agent to wait for"),
              timeoutSeconds: z.number().optional().describe("Max seconds to wait (default 120)"),
            }),
            execute: async ({ name: agentName, timeoutSeconds }) => {
              log("tool_call", "waitForAgent", { name: agentName, timeoutSeconds });
              const agent = this.agents.get(agentName);
              if (!agent) {
                return { name: agentName, status: "not_found", error: `Agent "${agentName}" not found` };
              }
              // Already finished
              if (agent.status === "completed" || agent.status === "errored") {
                return { name: agentName, status: agent.status };
              }
              // Heartbeat: log every 10s and reset the stream abort timeout
              const heartbeat = setInterval(() => {
                const currentAgent = this.agents.get(agentName);
                const currentStatus = currentAgent?.status || "unknown";
                this.callbacks.onIoLine("system", `Waiting for agent "${agentName}"... [${currentStatus}]`);
                log("tool_call", "waitForAgent heartbeat", { name: agentName, status: currentStatus });
                // Keep the stream abort timeout alive
                if (this.resetAbortTimeout) this.resetAbortTimeout();
              }, 10_000);
              // Wait for completion
              const waitTimeout = (timeoutSeconds || 120) * 1000;
              try {
                const status = await Promise.race([
                  new Promise<string>((resolve) => {
                    const resolvers = this.agentCompletionResolvers.get(agentName) || [];
                    resolvers.push(resolve);
                    this.agentCompletionResolvers.set(agentName, resolvers);
                  }),
                  new Promise<string>((resolve) => setTimeout(() => resolve("timeout"), waitTimeout)),
                ]);
                log("tool_result", "waitForAgent", { name: agentName, status });
                return { name: agentName, status };
              } finally {
                clearInterval(heartbeat);
              }
            },
          }),
        },
        stopWhen: stepCountIs(5),
      });

      let fullText = "";
      for await (const part of result.fullStream) {
        resetTimeout(); // Any activity resets the 30s idle countdown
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
      this.callbacks.onStatusUpdate("orchestrator", "idle");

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

      // Strip any old image data from previous history entries (e.g. snapshot user messages
      // that were already seen by the model in a prior round)
      for (let i = 0; i < this.history.length; i++) {
        this.history[i] = this.stripBase64FromMessage(this.history[i]);
      }

      // If a snapshot was captured this round, inject the image as a user message
      // so the model can actually see it (images only work in user messages with the
      // Mistral provider, not in tool results which get JSON-stringified).
      if (this.pendingSnapshotImage) {
        const imageBase64 = this.pendingSnapshotImage;
        this.pendingSnapshotImage = null;
        log("system", "injecting snapshot image as user message for next round");
        this.history.push({
          role: "user",
          content: [
            { type: "text", text: "[system] The webcam snapshot has been captured. Here is the image — analyze it and describe what you see to the user via respondToUser." },
            { type: "image", image: imageBase64, mediaType: "image/jpeg" },
          ],
        } as any);
        this.enqueue("system", "[snapshot image attached — describe what you see]");
      }
    } catch (err: any) {
      clearTimeout(timeout!);
      this.callbacks.onStatusUpdate("orchestrator", "idle");
      const isAbort = err?.name === "AbortError" || abortController?.signal?.aborted;
      log("system", isAbort ? "LLM request timed out (30s)" : "orchestrator error", { error: String(err) });
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.processing = false;
      this.resetAbortTimeout = null;
      this.callbacks.onBusyStateChange(false);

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
    // Handles both "data":"<base64>" (tool results) and "image":"<base64>" (user messages)
    const cleaned = json
      .replace(/"data"\s*:\s*"[A-Za-z0-9+/=]{200,}"/g, '"data":"[image stripped from history]"')
      .replace(/"image"\s*:\s*"[A-Za-z0-9+/=]{200,}"/g, '"image":"[image stripped from history]"');
    try {
      return JSON.parse(cleaned);
    } catch {
      return msg;
    }
  }

  closeAll(): void {
    this.closed = true;
    for (const [name, agent] of this.agents) {
      console.log(`[orchestrator] closing agent "${name}"`);
      agent.client.close();
    }
    this.agents.clear();
    // Drain any pending waitForAgent resolvers
    for (const [, resolvers] of this.agentCompletionResolvers) {
      for (const resolve of resolvers) resolve("closed");
    }
    this.agentCompletionResolvers.clear();
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "..." : s;
}
