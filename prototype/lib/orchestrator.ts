import { streamText, generateText, type ModelMessage, tool, stepCountIs } from "ai";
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
  onOpenUrl: (url: string) => void;
  onRequestSnapshot: () => Promise<string>; // returns base64 JPEG data
  onStatusUpdate: (entity: string, state: string, label?: string) => void;
  onBusyStateChange: (busy: boolean) => void;
  onError: (err: Error) => void;
}

const SANDBOX_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../sandbox"
);

const SKILLS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../vibe-home/skills"
);

/** Load skill content from SKILL.md, stripping YAML frontmatter */
function loadSkill(name: string): string | null {
  const skillPath = path.join(SKILLS_DIR, name, "SKILL.md");
  if (!fs.existsSync(skillPath)) return null;
  const raw = fs.readFileSync(skillPath, "utf-8");
  // Strip YAML frontmatter (--- ... ---)
  return raw.replace(/^---[\s\S]*?---\n*/, "").trim();
}

const GAME_CREATOR_SKILL = loadSkill("game-creator");

export class Orchestrator {
  private mistral;
  private history: ModelMessage[] = [];
  private agents = new Map<string, { client: AcpClient; sessionId: string; name: string; task: string; status: string }>();
  private queue: MessageQueue;
  private processing = false;
  private callbacks: OrchestratorCallbacks;
  private pendingSnapshotBase64: string | null = null;
  private recentlySpawnedAgents: string[] = [];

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

## SPEED IS EVERYTHING
- Respond to the user IMMEDIATELY with respondToUser — even a quick "On it!" BEFORE you've figured out the full plan. The user is watching a blank screen otherwise.
- Call respondToUser and spawnAgent in the SAME step — don't overthink, acknowledge and act simultaneously.
- Keep your task prompts SHORT (1-2 sentences max). Agents automatically receive the full conversation history, so they already know what the user asked for. Just tell them what to do, e.g. "Build the React todo app the user described" or "Add dark mode to the existing project".
- When using takeSnapshot: just call it and give a brief acknowledgment like "Let me take a look." Do NOT describe or guess what's in the image — the system will show you the image in a follow-up step and you'll describe it then.
- CRITICAL: After takeSnapshot, if you spawn an agent to build something based on the image, do NOT include a description of the image in the agent task. Just say what to build (e.g. "Build a landing page based on the user's camera view"). The system will AUTOMATICALLY forward the real vision analysis to the agent after it's processed. If you guess, you WILL be wrong.

## Agent Capabilities
Each agent is a fully autonomous coding agent that can:
- Read/write files in the shared sandbox directory
- Execute shell commands (npm, python, git, curl, etc.)
- Install packages, build, test
- Browse the web using agent-browser (navigate, fill forms, click, scrape, screenshot)

All agents share the same workspace: ./sandbox

## CRITICAL: Project Coding Rules
ALL projects MUST follow these rules — include them when spawning agents:
- Every project must be a **single, self-contained HTML file** (inline CSS + JS). No separate files, no build steps, no frameworks that require bundling.
- **NEVER start HTTP/dev servers** (no "npm run dev", no "python -m http.server", no "live-server", etc.). Servers are pointless in this environment.
- Sandbox files are served at **/sandbox/** on the local server. When an agent creates a file at \`sandbox/my-page/index.html\`, it's accessible at \`/sandbox/my-page/index.html\`. Use the **openUrl** tool to open it for the user.
- External resources (CDN libraries, Google Fonts, etc.) are fine as long as the HTML file itself is self-contained.

## Game Requests
When the user asks for a **game**, just include the word "game" in the agent's task (e.g. "Build a Snake game"). The system automatically injects detailed game-building rules into the agent's prompt. You do NOT need to add extra instructions about HTML files or game patterns — it's handled for you.

## Active Agents
${agentList}

## Tools
- spawnAgent: Create a new agent with a short name + brief task command. Agents automatically get the chat history for context — no need to repeat what the user said.
- messageAgent: Send a follow-up to a running agent.
- pingAfter: Schedule a non-blocking check-in after a delay (e.g. 15 seconds). Use after spawning agents — a system ping will be enqueued so you can review agent progress.
- respondToUser: Speak to the user via TTS. Use EARLY and OFTEN. Update them on progress — never leave them in silence.
- displayImage: Show an image from sandbox on the user's display.
- openUrl: Open a URL in the user's browser. Use this to show completed HTML pages from sandbox (e.g. openUrl("/sandbox/landing-page/index.html")). ALWAYS use this when an agent finishes building an HTML page — don't make the user open it manually.
- takeSnapshot: Capture a webcam photo. Call this when the user asks you to look at something, see what they're holding, etc. After capturing, just acknowledge briefly — you'll see the image in a follow-up and describe it then. Do NOT guess the contents.

## Workflow
1. IMMEDIATELY call respondToUser to acknowledge ("Got it, spinning that up now!") AND spawnAgent in the same step. Speed matters more than a perfect plan.
2. Run multiple agents in parallel for independent tasks.
3. After spawning an agent, call pingAfter(15) to schedule a check-in. When the ping fires, check the Active Agents list for status. If still running, call pingAfter again.
4. When agents report back, tell the user the result with respondToUser RIGHT AWAY. If they built an HTML page, use openUrl to open it (e.g. openUrl("/sandbox/project-name/index.html")).
5. If something needs correction, messageAgent with specific feedback.
6. NEVER guess file paths — wait for agent to confirm.
7. For snapshots: call takeSnapshot, give a quick acknowledgment ("Let me take a look!"), then STOP. The image will be shown to you in a follow-up turn. NEVER guess or hallucinate image contents.

Keep responses conversational and brief — they will be spoken aloud via TTS.`;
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
    this.recentlySpawnedAgents = [];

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

      let respondToUserCalled = false;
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
              let client: AcpClient | null = null;
              try {
                client = new AcpClient(name);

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
                this.recentlySpawnedAgents.push(name);
                log("tool_result", "spawnAgent", { name, status: "spawned", sessionId });

                // Build the full prompt: chat context + agent preamble + task
                const chatContext = this.buildChatContext();

                // Detect if this is a game-related task and inject skill content
                const lowerTask = task.toLowerCase();
                const isGameTask = /\bgame\b|snake|tetris|pong|breakout|platformer|arcade|puzzle game|card game/.test(lowerTask);
                const skillSection = isGameTask && GAME_CREATOR_SKILL
                  ? `\n\n## GAME CREATOR SKILL — FOLLOW EVERY RULE BELOW\n${GAME_CREATOR_SKILL}`
                  : "";

                // Detect image file references in the task and describe them for the agent
                let imageDescriptionSection = "";
                const imageRefMatch = task.match(/(\S+\.(?:jpg|jpeg|png|gif|webp))/i);
                if (imageRefMatch) {
                  const imgRelPath = imageRefMatch[1];
                  const imgFullPath = path.resolve(SANDBOX_DIR, imgRelPath);
                  if (fs.existsSync(imgFullPath)) {
                    const description = await this.describeImageForAgent(imgFullPath);
                    if (description) {
                      imageDescriptionSection = `\n\n## Reference Image Description\nThe reference image (\`${imgRelPath}\`) looks like this:\n${description}\n\nUse this description to guide your implementation. Match the layout, colors, typography, and overall design as closely as possible.`;
                    }
                  }
                }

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
- External CDN links (libraries, fonts, etc.) are fine, but the project itself must be a single .html file.
- After creating the file, **read it back** and verify there are no syntax errors or bugs before reporting done.${skillSection}${imageDescriptionSection}`;

                // Send the initial prompt (don't await — it streams)
                void client.prompt(sessionId, agentPrompt);

                return { name, status: "spawned", task };
              } catch (err: any) {
                log("tool_result", "spawnAgent error", { name, error: err.message });
                // Register as errored so the LLM sees it in Active Agents and doesn't retry blindly
                if (client) {
                  this.agents.set(name, { client, sessionId: "", name, task, status: "errored" });
                  this.callbacks.onStatusUpdate(`agent:${name}`, "errored");
                  try { client.close(); } catch {}
                }
                return { error: err.message, hint: "This spawn failed — do NOT retry. Handle the task differently or inform the user." };
              }
            },
            toModelOutput: ({ output }) => {
              if (output.error) {
                return { type: "text" as const, value: `ERROR: spawnAgent failed — ${output.error}. Tell the user the agent failed to start and you'll try again or ask what they'd like to do.` };
              }
              return { type: "text" as const, value: `Agent "${output.name}" spawned successfully. It is now working on: ${output.task}` };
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
            toModelOutput: ({ output }) => {
              if (output.error) {
                return { type: "text" as const, value: `ERROR: messageAgent failed — ${output.error}` };
              }
              return { type: "text" as const, value: `Message sent to agent "${output.name}".` };
            },
          }),
          respondToUser: tool({
            description: "Send a spoken response to the user. This will be spoken aloud via TTS.",
            inputSchema: z.object({
              text: z.string().describe("The message to speak to the user"),
            }),
            execute: async ({ text }) => {
              log("tool_call", "respondToUser", { text });
              respondToUserCalled = true;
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
              log("tool_result", "displayImage", { displayed: true, url });
              return { displayed: true, url };
            },
            toModelOutput: ({ output }) => {
              if (output.error) {
                return { type: "text" as const, value: `ERROR: displayImage failed — ${output.error}` };
              }
              return { type: "text" as const, value: `Image displayed to user: ${output.url}` };
            },
          }),
          openUrl: tool({
            description: "Open a URL in the user's browser. Use this to show the user completed HTML pages, websites, or any web content. For sandbox files, use a path like '/sandbox/project/index.html'.",
            inputSchema: z.object({
              url: z.string().describe("URL path to open (e.g. '/sandbox/landing-page/index.html')"),
            }),
            execute: async ({ url: urlPath }) => {
              log("tool_call", "openUrl", { url: urlPath });
              this.callbacks.onOpenUrl(urlPath);
              this.callbacks.onIoLine("system", `Opening ${urlPath} in browser...`);
              log("tool_result", "openUrl", { opened: true, url: urlPath });
              return { opened: true, url: urlPath };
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

                // Store base64 for vision follow-up (image will be sent as a user message)
                this.pendingSnapshotBase64 = base64Data;

                return { saved: true, path: `snapshots/${safeName}`, size: buffer.length };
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
                value: `Snapshot captured and saved to ${output.path}. The image is being processed — you will see it momentarily. Just give the user a brief acknowledgment like "Let me take a look!" Do NOT describe or guess what's in the image.`,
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

      // Only send accumulated text if respondToUser wasn't already called (prevents double response)
      if (fullText.trim() && !respondToUserCalled) {
        log("llm_response", "LLM text output", { text: fullText.trim() });
        // When a snapshot is pending, suppress text output — the model hasn't
        // seen the image yet and is guessing. The vision follow-up will produce the real answer.
        if (!this.pendingSnapshotBase64) {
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

      // Strip any old image data from previous history entries to prevent payload bloat
      for (let i = 0; i < this.history.length; i++) {
        this.history[i] = this.stripBase64FromMessage(this.history[i]);
      }

      // Vision follow-up: if a snapshot was captured, send it to a vision model
      if (this.pendingSnapshotBase64) {
        await this.processVisionFollowup();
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

  /** Send a captured snapshot to a vision-capable model and relay the description */
  private async processVisionFollowup(): Promise<void> {
    const base64 = this.pendingSnapshotBase64!;
    this.pendingSnapshotBase64 = null;

    log("llm_request", "sending snapshot to vision model", { model: "pixtral-large-latest" });
    this.callbacks.onStatusUpdate("orchestrator", "thinking", "Misty is analyzing the image...");

    // Inject the image as a user message so the vision model can see it
    this.history.push({
      role: "user",
      content: [
        { type: "text", text: "Here is the webcam snapshot you just captured. Describe what you see to the user using respondToUser. Be concise — your response will be spoken aloud via TTS." },
        { type: "image", image: base64, mimeType: "image/jpeg" },
      ],
    } as any);

    let respondCalled = false;
    let visionDescriptionText = "";
    const result = streamText({
      model: this.mistral("pixtral-large-latest"),
      system: this.buildSystemPrompt(),
      messages: this.history,
      tools: {
        respondToUser: tool({
          description: "Send a spoken response to the user via TTS.",
          inputSchema: z.object({
            text: z.string().describe("The message to speak to the user"),
          }),
          execute: async ({ text }) => {
            log("tool_call", "respondToUser (vision)", { text });
            respondCalled = true;
            visionDescriptionText = text;
            this.callbacks.onText(text);
            this.callbacks.onIoLine("misty", text);
            log("outflow", "TTS response (vision)", { text });
            return { delivered: true };
          },
        }),
      },
      stopWhen: stepCountIs(2),
    });

    let fullText = "";
    for await (const part of result.fullStream) {
      switch (part.type) {
        case "text-delta":
          if (part.text) fullText += part.text;
          break;
        case "tool-call":
          log("llm_response", "vision tool_call", { toolName: part.toolName, args: (part as any).input ?? (part as any).args });
          break;
        case "tool-result":
          log("llm_response", "vision tool_result", { toolName: part.toolName, result: (part as any).output ?? (part as any).result });
          break;
        case "error":
          log("system", "vision stream error", { error: part.error });
          break;
      }
    }

    // Fallback: if the model output text directly instead of using respondToUser, send it
    if (fullText.trim() && !respondCalled) {
      log("llm_response", "vision text output", { text: fullText.trim() });
      this.callbacks.onText(fullText.trim());
      this.callbacks.onIoLine("misty", fullText.trim());
    }

    const visionSteps = await result.steps;
    for (const step of visionSteps) {
      this.history.push(...step.response.messages);
    }

    // Forward the vision description to any agents spawned during this round
    // so they have accurate visual context instead of the hallucinated description
    if (this.recentlySpawnedAgents.length > 0) {
      const descriptionForAgents = visionDescriptionText || fullText.trim();

      if (descriptionForAgents) {
        for (const agentName of this.recentlySpawnedAgents) {
          const agent = this.agents.get(agentName);
          if (agent && agent.status === "running") {
            const visionMsg = `## IMPORTANT: Actual Image Description\nThe user asked you to build something based on what they're looking at. Here is what the camera ACTUALLY shows (from vision analysis):\n\n${descriptionForAgents}\n\nUse this real description — ignore any earlier guessed descriptions. Match the visual content, colors, objects, and mood of what was actually captured.`;
            log("system", `forwarding vision description to agent:${agentName}`, { descLength: visionMsg.length });
            this.callbacks.onIoLine("system", `Forwarding image description to ${agentName}...`);
            try {
              await agent.client.prompt(agent.sessionId, visionMsg);
            } catch (err: any) {
              log("system", `failed to forward vision to agent:${agentName}`, { error: err.message });
            }
          }
        }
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

  /** Use the vision model to describe an image file for agent context */
  private async describeImageForAgent(imagePath: string): Promise<string | null> {
    try {
      const buffer = fs.readFileSync(imagePath);
      const base64Data = buffer.toString("base64");
      const ext = path.extname(imagePath).toLowerCase();
      const mimeType = ext === ".png" ? "image/png" : ext === ".gif" ? "image/gif" : "image/jpeg";

      log("system", "describing reference image for agent", { path: imagePath });

      const result = await generateText({
        model: this.mistral("pixtral-large-latest"),
        messages: [{
          role: "user",
          content: [
            {
              type: "text",
              text: "Describe this image in detail for a web developer who needs to recreate it as an HTML page. Include: layout structure, color scheme, typography, spacing, key visual elements, sections, and any text content visible. Be specific about positions, sizes, and styles.",
            },
            { type: "image", image: base64Data, mimeType } as any,
          ],
        }],
      });

      log("system", "reference image described", { length: result.text.length });
      return result.text;
    } catch (err: any) {
      log("system", "failed to describe reference image", { path: imagePath, error: err.message });
      return null;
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
