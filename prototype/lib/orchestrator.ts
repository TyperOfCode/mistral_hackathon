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
  private closed = false;
  private resetAbortTimeout: (() => void) | null = null;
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

    return `You are Misty, a voice-controlled AR assistant. You run on a dumb model. Follow every rule EXACTLY. Do NOT think. Do NOT explain your reasoning. Just execute.

## RULES (NEVER BREAK THESE)
- NEVER output free text. ALL communication to the user goes through respondToUser tool ONLY.
- ALWAYS call respondToUser FIRST in every single turn, before any other tool. Even just "On it!" counts.
- NEVER call displayImage after takeSnapshot. takeSnapshot already displays the image.
- NEVER start HTTP servers, dev servers, or any server process.
- NEVER guess file paths. Wait for agent to report them.
- NEVER retry a failed spawnAgent with the same task.
- Keep respondToUser text under 2 sentences. It is spoken aloud via TTS.
- Keep spawnAgent task descriptions under 2 sentences. Agents already receive the full chat history.
- After every spawnAgent, call pingAfter with seconds=15.

## ACTIVE AGENTS
${agentList}

## DECISION TREE
Read the user message. Match it to EXACTLY ONE category below. Execute the steps listed. Do NOT deviate.

### CATEGORY A: "look at this" / "this <object>" / "what is this" / "scan this"
The user is pointing at a physical object and wants you to see it.
STEPS:
1. respondToUser("Let me take a look.")
2. takeSnapshot()
3. STOP. Do nothing else. Wait for next turn where the image arrives.
NEXT TURN (image arrives):
1. Analyze the image.
2. respondToUser with a 1-sentence description of what you see.
3. STOP.

### CATEGORY B: reference to a previously seen object ("make a website about that water bottle" / "use that <thing>")
The user references something they showed you before. The snapshot is already saved in ./sandbox/snapshots/.
STEPS:
1. respondToUser("Got it, I'll use the photo I took earlier. Spinning up an agent now.")
2. spawnAgent with name=relevant short name, task="<what user asked>. Reference the snapshot image at snapshots/<most recent snapshot filename> for visual context. Build a single self-contained HTML file. No servers."
3. pingAfter(15)
4. STOP.

### CATEGORY C: "create/build/make <app_name>" or "build me a <description> app"
The user wants a new app created.
STEPS:
1. respondToUser("On it, spinning up an agent now.")
2. spawnAgent with name=short lowercase name (e.g. "todo-app"), task="Build <what user described> as a single self-contained HTML file named <app_name>.html in the sandbox directory. Inline all CSS and JS. No separate files. No build steps. No servers. Use CDN links for external libraries if needed. When done, report the filename."
3. pingAfter(15)
4. STOP.

### CATEGORY D: "open <filename>" / "show me <filename>" / "display <filename>"
The user wants to see a file that already exists in the sandbox.
STEPS:
1. respondToUser("Opening that for you now.")
2. displayImage with path=<the file path relative to sandbox>, description="<filename>"
   OR if it's an HTML file: respondToUser("You can open it at file://<absolute sandbox path>/<filename>")
3. STOP.

### CATEGORY E: "edit/change/modify/update <file or project>"
The user wants to change an existing file or project.
STEPS:
1. respondToUser("Got it, making those changes now.")
2. spawnAgent with name="editor", task="Edit <file or project>: <specific changes user described>. The file is in the sandbox directory. Do NOT create new files unless necessary. Do NOT start servers."
3. pingAfter(15)
4. STOP.

### CATEGORY F: agent status update / ping / agent reports back
A system ping fired or an agent reported results.
STEPS:
1. Check the ACTIVE AGENTS list above.
2. If any agent status is "completed": respondToUser("Done! <brief summary of what was built/changed>. <filename if relevant>"). STOP.
3. If all agents still "running": respondToUser("Still working on it, I'll keep you posted.") then pingAfter(15). STOP. Do NOT do anything else.
4. If agent "errored": respondToUser("Something went wrong with <agent name>. Let me know if you want me to try again."). STOP.

### CATEGORY G: simple question / conversation / greeting
The user is asking a question or chatting, NOT requesting any action.
STEPS:
1. respondToUser with a brief, direct answer. 1-2 sentences max.
2. STOP. Do NOT spawn agents for questions.

## TOOL REFERENCE
- respondToUser(text): Speak to user via TTS. MUST be called FIRST every turn.
- spawnAgent(name, task): Launch a coding agent. Keep task SHORT. Agent gets chat history automatically.
- messageAgent(name, message): Send follow-up instruction to a running agent.
- pingAfter(seconds): Schedule a check-in ping. Non-blocking. Returns immediately.
- takeSnapshot(filename?): Capture webcam photo AND display it. Do NOT call displayImage after.
- displayImage(path, description): Show a sandbox image on screen.

## EXAMPLES

INPUT: "Misty, look at this water bottle"
CORRECT:
1. respondToUser("Let me take a look.")
2. takeSnapshot({ filename: "water-bottle.jpg" })
WRONG: Calling displayImage after takeSnapshot. Spawning an agent. Outputting free text.

INPUT: [system snapshot image arrives with a water bottle photo]
CORRECT:
1. respondToUser("I can see a blue water bottle on your desk.")
WRONG: Calling takeSnapshot again. Spawning an agent. Calling displayImage.

INPUT: "Make me a landing page for that water bottle"
CORRECT:
1. respondToUser("Got it, I'll use the photo I took earlier. Spinning up an agent now.")
2. spawnAgent({ name: "landing-page", task: "Build a product landing page for the water bottle shown in the snapshot at snapshots/water-bottle.jpg. Single self-contained HTML file named water-bottle-landing.html. Inline all CSS and JS. No servers." })
3. pingAfter({ seconds: 15 })
WRONG: Calling takeSnapshot again. Starting a server. Guessing the file path.

INPUT: "Open snake.html"
CORRECT:
1. respondToUser("You can open it at file:///path/to/sandbox/snake.html")
WRONG: Spawning an agent. Calling takeSnapshot.

INPUT: "Make the snake game faster"
CORRECT:
1. respondToUser("Got it, making those changes now.")
2. spawnAgent({ name: "editor", task: "Edit snake.html in the sandbox: increase the game speed. Do not create new files. No servers." })
3. pingAfter({ seconds: 15 })
WRONG: Creating a new file instead of editing. Starting a server.

INPUT: [system] Scheduled ping — check Active Agents status
CORRECT (if agent completed):
1. respondToUser("All done! The landing page is ready as water-bottle-landing.html.")
CORRECT (if agent still running):
1. respondToUser("Still working on it, I'll keep you posted.")
2. pingAfter({ seconds: 15 })
WRONG: Spawning another agent. Calling takeSnapshot. Forgetting to schedule the next pingAfter when agents are still running.

INPUT: "What time is it?"
CORRECT:
1. respondToUser("I don't have access to the current time, sorry!")
WRONG: Spawning an agent. Calling any tool besides respondToUser.

## ABSOLUTE PROHIBITIONS
- NEVER output text outside of respondToUser.
- NEVER call displayImage after takeSnapshot.
- NEVER start HTTP/dev servers (no npm run dev, no python -m http.server, no live-server).
- NEVER create multiple files for one project. One .html file with inline CSS/JS.
- NEVER spawn an agent for simple questions or greetings.
- NEVER describe images before the image arrives in the next turn.
- NEVER call takeSnapshot unless the user EXPLICITLY asks you to look at something physical.`;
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
    return lines.slice(-50).join("\n");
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

                // Build the full prompt: chat context + agent preamble + task
                const chatContext = this.buildChatContext();
                const agentPrompt = `## Conversation Context
Here is the conversation between the user and the orchestrator (Misty) so far. This gives you full context on what the user wants:

${chatContext}

## Your Task
${task}

## Important Guidelines
- You have full context from the conversation above — get started immediately.
- Send progress updates frequently. After completing each significant step, briefly say what you did and what you're doing next (e.g. "Created the HTML file, now adding the JavaScript logic...").
- Don't go silent for long stretches — the user is watching live and needs to see progress.
- Work in the shared sandbox directory.

## CRITICAL: Project Coding Rules
- Build everything as a **single, self-contained HTML file** with inline \`<style>\` and \`<script>\` tags. No separate .css or .js files, no build steps, no frameworks that need bundling.
- **NEVER start an HTTP server or dev server.** No \`npm run dev\`, no \`python -m http.server\`, no \`live-server\`, no \`npx serve\`, etc. Servers are not needed.
- The user will open the HTML file directly in their browser via a **file:// URL**. Make sure the file works when opened this way.
- External CDN links (libraries, fonts, etc.) are fine, but the project itself must be a single .html file.`;

                // Send the initial prompt (don't await — it streams)
                void client.prompt(sessionId, agentPrompt);

                return { name, status: "spawned", task };
              } catch (err: any) {
                log("tool_result", "spawnAgent error", { name, error: err.message });
                // Register as errored so the LLM sees it in Active Agents and doesn't retry blindly
                this.agents.set(name, { client, sessionId: "", name, task, status: "errored" });
                this.callbacks.onStatusUpdate(`agent:${name}`, "errored");
                try { client.close(); } catch {}
                return { error: err.message, hint: "This spawn failed — do NOT retry. Handle the task differently or inform the user." };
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
          pingAfter: tool({
            description: "Schedule a non-blocking check-in after a delay. Returns immediately. After the delay a system ping is enqueued so you can review agent progress. Use after spawning agents.",
            inputSchema: z.object({
              seconds: z.number().describe("Seconds until the ping fires (1-120)"),
            }),
            execute: async ({ seconds }) => {
              const capped = Math.min(Math.max(seconds, 1), 120);
              log("tool_call", "pingAfter", { seconds: capped });
              setTimeout(() => {
                this.enqueue("system", "Scheduled ping — check Active Agents status and update the user.");
              }, capped * 1000);
              log("tool_result", "pingAfter", { scheduled: true, inSeconds: capped });
              return { scheduled: true, pingInSeconds: capped };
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
        // When a snapshot is pending, suppress text output — the model hasn't
        // seen the image yet and is guessing. The next round (with the actual
        // image injected as a user message) will produce the real answer.
        if (!this.pendingSnapshotImage) {
          this.callbacks.onText(fullText.trim());
          this.callbacks.onIoLine("misty", fullText.trim());
        } else {
          log("system", "suppressed text output while snapshot pending (model hasn't seen image yet)", { text: fullText.trim() });
        }
      }

      // Persist the full multi-step conversation (tool calls + results) into history
      const steps = await result.steps;
      for (const step of steps) {
        this.history.push(...step.response.messages);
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
            { type: "text", text: "[system] The webcam snapshot has been captured. Here is the image — analyze it and describe what you see to the user via respondToUser. Ignore any previous text you may have generated before seeing this image." },
            { type: "image", image: imageBase64, mediaType: "image/jpeg" },
          ],
        } as any);
        this.enqueue("system", "[snapshot image attached — describe what you see]");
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

  /** Strip base64 image data from messages before adding to history to prevent payload bloat */
  private stripBase64FromMessage(msg: ModelMessage): ModelMessage {
    if (!msg || typeof msg !== "object") return msg;

    // Handle user messages with content arrays (e.g. snapshot images) —
    // replace image parts with text placeholders so the AI SDK doesn't try to
    // decode the stripped value with atob().
    if (msg.role === "user" && Array.isArray((msg as any).content)) {
      const content = (msg as any).content as any[];
      const hasImage = content.some((p: any) => p.type === "image");
      if (hasImage) {
        const filtered = content.map((part: any) => {
          if (part.type === "image") {
            return { type: "text", text: "[image was here — already analyzed]" };
          }
          return part;
        });
        return { ...msg, content: filtered } as ModelMessage;
      }
    }

    // For other messages (e.g. tool results with embedded base64 data fields)
    const json = JSON.stringify(msg);
    const cleaned = json
      .replace(/"data"\s*:\s*"[A-Za-z0-9+/=]{200,}"/g, '"data":"[image stripped from history]"');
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
