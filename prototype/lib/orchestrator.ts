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
  return raw.replace(/^---[\s\S]*?---\n*/, "").trim();
}

const GAME_CREATOR_SKILL = loadSkill("game-creator");

const BUILD_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

export class Orchestrator {
  private mistral;
  private history: ModelMessage[] = [];
  private activeAgent: { client: AcpClient; sessionId: string; name: string; task: string; status: string } | null = null;
  private building = false;
  private queue: MessageQueue;
  private processing = false;
  private callbacks: OrchestratorCallbacks;

  constructor(apiKey: string, queue: MessageQueue, callbacks: OrchestratorCallbacks) {
    this.mistral = createMistral({ apiKey });
    this.queue = queue;
    this.callbacks = callbacks;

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
    return `You are Misty, a voice-controlled AI coding assistant.
You help the user by building projects one at a time in a shared sandbox directory.

Working directory: ./sandbox

## RULES (NEVER BREAK THESE)
- NEVER output free text. ALL communication to the user goes through respondToUser tool ONLY.
- ALWAYS call respondToUser FIRST in every single turn, before any other tool. Even just "On it!" counts.
- NEVER start HTTP servers, dev servers, or any server process.
- NEVER guess file paths. Wait for buildProject to report them.
- Keep respondToUser text under 2 sentences. It is spoken aloud via TTS.

## Tools
- respondToUser: Speak to the user via TTS. Use EARLY and OFTEN.
- takeSnapshot: Capture a webcam photo and analyze it. Returns a text description of what the camera sees. Use when the user asks you to look at something.
- buildProject: Spawn a coding agent to build a project. Blocks until done. Returns the output file path. Only one build at a time.
- openUrl: Open a file from the sandbox in the user's browser. Use this to show completed HTML pages.

## CRITICAL: Project Coding Rules
ALL projects MUST follow these rules:
- Every project must be a **single, self-contained HTML file** (inline CSS + JS). No separate files, no build steps, no frameworks that require bundling.
- **NEVER start HTTP/dev servers.** Servers are pointless in this environment.
- Sandbox files are served at **/sandbox/** on the local server. When buildProject creates a file at \`sandbox/my-page/index.html\`, it's accessible at \`/sandbox/my-page/index.html\`.
- External resources (CDN libraries, Google Fonts, etc.) are fine as long as the HTML file itself is self-contained.

## Game Requests
When the user asks for a **game**, include the word "game" in the buildProject task. The system automatically injects game-building rules.

## Workflow
1. IMMEDIATELY call respondToUser to acknowledge ("Got it, building that now!")
2. If the user wants you to look at something, call takeSnapshot — it returns a text description AND a file path you can use.
3. Call buildProject with a short task description. If you have a snapshot, include BOTH the description AND the snapshot file path in the task so the builder can use the real image.
4. When buildProject returns, use openUrl to open the result, and respondToUser to tell the user it's ready.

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
    return lines.slice(-30).join("\n");
  }

  private formatQueuedMessages(messages: QueuedMessage[]): string {
    return messages
      .map(m => `[${m.source}] ${m.content}`)
      .join("\n");
  }

  /** Cap history at 40 messages: keep first 2 (system context) + last 38 */
  private pruneHistory(): void {
    if (this.history.length <= 40) return;
    const head = this.history.slice(0, 2);
    const tail = this.history.slice(-38);
    this.history = [...head, ...tail];
  }

  private async processQueue(): Promise<void> {
    if (this.processing) return;
    if (this.queue.length === 0) return;

    // Busy guard: if a build is in progress, auto-respond and drop
    if (this.building) {
      const messages = this.queue.drain();
      log("inflow", "busy guard — dropping messages during build", messages.map(m => ({ source: m.source, content: m.content })));
      this.callbacks.onText("Still working on that, hang tight!");
      this.callbacks.onIoLine("misty", "Still working on that, hang tight!");
      return;
    }

    this.processing = true;
    this.callbacks.onBusyStateChange(true);

    try {
      const messages = this.queue.drain();
      const formatted = this.formatQueuedMessages(messages);

      log("inflow", `processing ${messages.length} queued message(s)`, messages.map(m => ({ source: m.source, content: m.content })));

      this.history.push({ role: "user", content: formatted });
      this.pruneHistory();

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
          takeSnapshot: tool({
            description: "Capture a photo from the user's webcam and analyze it with vision AI. Returns a text description of what the camera sees. Use when the user asks you to look at something, see what they're holding, etc.",
            inputSchema: z.object({
              reason: z.string().optional().describe("Brief reason for taking the snapshot"),
            }),
            execute: async ({ reason }) => {
              log("tool_call", "takeSnapshot", { reason });
              try {
                this.callbacks.onIoLine("system", "Capturing webcam snapshot...");
                this.callbacks.onStatusUpdate("orchestrator", "thinking", "Analyzing image...");

                const base64Data = await this.callbacks.onRequestSnapshot();

                // Save snapshot to disk
                const snapshotsDir = path.join(SANDBOX_DIR, "snapshots");
                if (!fs.existsSync(snapshotsDir)) {
                  fs.mkdirSync(snapshotsDir, { recursive: true });
                }
                const safeName = `snapshot-${Date.now()}.jpg`;
                const fullPath = path.join(snapshotsDir, safeName);
                const buffer = Buffer.from(base64Data, "base64");
                fs.writeFileSync(fullPath, buffer);

                this.callbacks.onIoLine("system", `Snapshot saved: snapshots/${safeName}`);

                // Run vision analysis inline
                log("llm_request", "running inline vision analysis", { model: "mistral-large-latest" });
                const visionResult = await generateText({
                  model: this.mistral("mistral-large-latest"),
                  messages: [{
                    role: "user",
                    content: [
                      {
                        type: "text",
                        text: "Describe what you see in this image in detail. Include: objects, colors, text, layout, and anything notable. Be specific but concise (2-4 sentences).",
                      },
                      { type: "image", image: base64Data, mimeType: "image/jpeg" } as any,
                    ],
                  }],
                });

                const description = visionResult.text.trim();
                log("tool_result", "takeSnapshot", { saved: true, path: `snapshots/${safeName}`, descriptionLength: description.length });
                this.callbacks.onIoLine("system", `Vision: ${description}`);

                return { saved: true, path: `snapshots/${safeName}`, description };
              } catch (err: any) {
                log("tool_result", "takeSnapshot error", { error: err.message });
                return { error: err.message };
              }
            },
            toModelOutput: ({ output }) => {
              if (output.error) {
                return { type: "text" as const, value: `ERROR: takeSnapshot failed — ${output.error}` };
              }
              return { type: "text" as const, value: `Snapshot captured and saved to ${output.path} (accessible at /sandbox/${output.path}). Here's what the camera sees: ${output.description}` };
            },
          }),
          buildProject: tool({
            description: "Spawn a coding agent to build a project. Blocks until done. Only one build at a time. Returns the output file path on success.",
            inputSchema: z.object({
              task: z.string().describe("Short task description for the coding agent (1-2 sentences). Include any vision description if relevant."),
            }),
            execute: async ({ task }) => {
              log("tool_call", "buildProject", { task });

              if (this.building) {
                return { error: "A build is already in progress. Wait for it to finish." };
              }

              this.building = true;
              let client: AcpClient | null = null;
              const buildStart = Date.now();

              try {
                client = new AcpClient("builder");

                // --- Chunk buffering (squash by messageId) ---
                let currentMsgId: string | null = null;
                let msgBuffer = "";
                let flushTimer: ReturnType<typeof setTimeout> | null = null;

                const flushBuffer = () => {
                  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
                  if (msgBuffer.trim()) {
                    this.callbacks.onIoLine("agent:builder", msgBuffer.trim());
                  }
                  msgBuffer = "";
                  currentMsgId = null;
                };

                // --- Completion detection ---
                // The ACP agent doesn't reliably fire a "completed" status event.
                // We rely on: (1) status event, (2) prompt() response, (3) 5-min hard timeout.
                const completion = new Promise<string>((resolve, reject) => {
                  const timeout = setTimeout(() => {
                    reject(new Error("Build timed out after 5 minutes"));
                  }, BUILD_TIMEOUT_MS);

                  client!.on("update", (params: any) => {
                    const update = params.update || params;
                    const sessionUpdate = update.sessionUpdate;
                    const msgId = update._meta?.messageId;
                    const chunkText = update.content?.text || "";

                    if (msgId && currentMsgId && msgId !== currentMsgId) {
                      flushBuffer();
                    }

                    if (sessionUpdate === "agent_message_chunk" || sessionUpdate === "user_message_chunk") {
                      currentMsgId = msgId || currentMsgId;
                      msgBuffer += chunkText;
                      if (flushTimer) clearTimeout(flushTimer);
                      flushTimer = setTimeout(flushBuffer, 500);
                      return;
                    }

                    if (sessionUpdate === "available_commands_update") return;

                    flushBuffer();

                    const text = params.text || update.text;
                    if (text) {
                      this.callbacks.onIoLine("agent:builder", text);
                    }
                  });

                  client!.on("message", (text: string) => {
                    const buffered = msgBuffer.trim();
                    flushBuffer();
                    if (text.trim() !== buffered) {
                      this.callbacks.onIoLine("agent:builder", text);
                    }
                    log("agent_event", "agent:builder message", { text: truncate(text, 500) });
                  });

                  client!.on("tool_call", (info: { name: string; input: string }) => {
                    flushBuffer();
                    log("agent_event", "agent:builder tool_call", { tool: info.name, input: truncate(info.input, 500) });
                    this.callbacks.onIoLine("agent:builder", `[tool] ${info.name}: ${truncate(info.input, 200)}`);
                  });

                  client!.on("status", (status: string) => {
                    flushBuffer();
                    log("agent_event", "agent:builder status", { status });
                    this.callbacks.onIoLine("agent:builder", `[status: ${status}]`);

                    if (this.activeAgent) this.activeAgent.status = status;

                    if (status === "completed") {
                      clearTimeout(timeout);
                      this.callbacks.onStatusUpdate("agent:builder", "completed");
                      resolve("completed");
                    } else if (status === "errored") {
                      clearTimeout(timeout);
                      this.callbacks.onStatusUpdate("agent:builder", "errored");
                      reject(new Error("Agent errored"));
                    }
                  });

                  client!.on("error", (err: Error) => {
                    flushBuffer();
                    this.callbacks.onIoLine("agent:builder", `[error] ${err.message}`);
                  });
                });

                // Initialize and start the agent
                await client.initialize();
                const sessionId = await client.createSession(SANDBOX_DIR);
                this.activeAgent = { client, sessionId, name: "builder", task, status: "running" };
                this.callbacks.onStatusUpdate("agent:builder", "working", "Builder is working...");
                this.callbacks.onIoLine("system", `Spawned builder agent: ${task}`);

                // Build agent prompt
                const chatContext = this.buildChatContext();
                const lowerTask = task.toLowerCase();
                const isGameTask = /\bgame\b|snake|tetris|pong|breakout|platformer|arcade|puzzle game|card game/.test(lowerTask);
                const skillSection = isGameTask && GAME_CREATOR_SKILL
                  ? `\n\n## GAME CREATOR SKILL — FOLLOW EVERY RULE BELOW\n${GAME_CREATOR_SKILL}`
                  : "";

                const agentPrompt = `## Conversation Context
Here is the conversation between the user and the orchestrator (Misty) so far:

${chatContext}

## Your Task
${task}

## Important Guidelines
- You have full context from the conversation above — get started immediately.
- Send progress updates frequently. After completing each significant step, briefly say what you did and what you're doing next.
- Don't go silent for long stretches — the user is watching live and needs to see progress.
- Work in the shared sandbox directory.

## CRITICAL: Project Coding Rules
- Build everything as a **single, self-contained HTML file** with inline \`<style>\` and \`<script>\` tags. No separate .css or .js files, no build steps, no frameworks that need bundling.
- **NEVER start an HTTP server or dev server.** No \`npm run dev\`, no \`python -m http.server\`, no \`live-server\`, no \`npx serve\`, etc.
- The user will open the HTML file directly in their browser. Make sure it works when opened this way.
- External CDN links (libraries, fonts, etc.) are fine, but the project itself must be a single .html file.
- Snapshot images from the user's webcam are stored in the \`snapshots/\` subdirectory. If the task mentions a snapshot path, reference it with a relative path (e.g. \`<img src="snapshots/snapshot-123.jpg">\` from sandbox root, or \`<img src="../snapshots/snapshot-123.jpg">\` from a subdirectory). Always use real snapshot images when available instead of SVG placeholders or placeholder images.
- After creating the file, **read it back** and verify there are no syntax errors or bugs before reporting done.${skillSection}`;

                // Send prompt and await completion via multiple signals:
                // 1. Status event ("completed") from ACP
                // 2. Prompt response (session/prompt JSON-RPC reply)
                // 3. 5-minute hard timeout as ultimate fallback
                const promptFinished = client.prompt(sessionId, agentPrompt)
                  .then(() => "prompt_resolved" as const)
                  .catch(() => "prompt_error" as const);

                try {
                  await Promise.race([completion, promptFinished]);
                } catch {
                  // Status "errored" or timeout — still check for output files below
                  log("agent_event", "agent:builder completion race caught error — checking for output");
                }

                // Scan sandbox for newest .html file modified after build start
                const outputPath = this.findNewestHtml(buildStart);
                log("tool_result", "buildProject", { status: "completed", outputPath });

                // Auto-open the result in the browser
                if (outputPath) {
                  const url = `/sandbox/${outputPath}`;
                  this.callbacks.onOpenUrl(url);
                  this.callbacks.onIoLine("system", `Opening ${url} in browser...`);
                }

                return { status: "completed", path: outputPath };
              } catch (err: any) {
                log("tool_result", "buildProject error", { error: err.message });
                return { error: err.message };
              } finally {
                // Cleanup
                if (client) {
                  try { client.close(); } catch {}
                }
                this.activeAgent = null;
                this.building = false;
              }
            },
            toModelOutput: ({ output }) => {
              if (output.error) {
                return { type: "text" as const, value: `ERROR: buildProject failed — ${output.error}` };
              }
              const pathInfo = output.path ? ` Output file: ${output.path}` : " No HTML file found in sandbox.";
              return { type: "text" as const, value: `Build completed successfully.${pathInfo}` };
            },
          }),
          openUrl: tool({
            description: "Open a file from the sandbox in the user's browser. Pass a path relative to the sandbox directory (e.g. 'landing-page/index.html').",
            inputSchema: z.object({
              path: z.string().describe("File path relative to the sandbox directory (e.g. 'landing-page/index.html')"),
            }),
            execute: async ({ path: filePath }) => {
              log("tool_call", "openUrl", { path: filePath });
              const cleaned = filePath.replace(/^\/?(sandbox\/)+/, "");
              const fullPath = path.resolve(SANDBOX_DIR, cleaned);

              if (!fullPath.startsWith(SANDBOX_DIR)) {
                return { error: "Path must be within the sandbox directory" };
              }

              if (!fs.existsSync(fullPath)) {
                return { error: `File not found: ${cleaned}` };
              }

              const url = `/sandbox/${cleaned}`;
              this.callbacks.onOpenUrl(url);
              this.callbacks.onIoLine("system", `Opening ${cleaned} in browser...`);
              log("tool_result", "openUrl", { opened: true, url });
              return { opened: true, url };
            },
          }),
        },
        stopWhen: stepCountIs(6),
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

      if (fullText.trim() && !respondToUserCalled) {
        log("llm_response", "LLM text output", { text: fullText.trim() });
        this.callbacks.onText(fullText.trim());
        this.callbacks.onIoLine("misty", fullText.trim());
      }

      // Persist multi-step conversation into history
      const steps = await result.steps;
      for (const step of steps) {
        this.history.push(...step.response.messages);
      }

      // Strip base64 from history to prevent payload bloat
      for (let i = 0; i < this.history.length; i++) {
        this.history[i] = this.stripBase64FromMessage(this.history[i]);
      }

      this.pruneHistory();
      this.callbacks.onStatusUpdate("orchestrator", "idle");
    } catch (err) {
      this.callbacks.onStatusUpdate("orchestrator", "idle");
      log("system", "orchestrator error", { error: String(err) });
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.processing = false;
      this.callbacks.onBusyStateChange(false);

      if (this.queue.length > 0) {
        void this.processQueue();
      }
    }
  }

  /** Find the newest .html file in SANDBOX_DIR modified after the given timestamp */
  private findNewestHtml(afterMs: number): string | null {
    try {
      let newest: { path: string; mtime: number } | null = null;

      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "snapshots") continue;
            walk(full);
          } else if (entry.name.endsWith(".html")) {
            const stat = fs.statSync(full);
            if (stat.mtimeMs >= afterMs) {
              if (!newest || stat.mtimeMs > newest.mtime) {
                newest = { path: full, mtime: stat.mtimeMs };
              }
            }
          }
        }
      };

      walk(SANDBOX_DIR);

      if (newest) {
        // Return path relative to sandbox
        return path.relative(SANDBOX_DIR, (newest as { path: string; mtime: number }).path);
      }
      return null;
    } catch {
      return null;
    }
  }

  /** Strip base64 image data from messages to prevent payload bloat */
  private stripBase64FromMessage(msg: ModelMessage): ModelMessage {
    if (!msg || typeof msg !== "object") return msg;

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
    if (this.activeAgent) {
      console.log(`[orchestrator] closing active agent "${this.activeAgent.name}"`);
      try { this.activeAgent.client.close(); } catch {}
      this.activeAgent = null;
    }
    this.building = false;
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "..." : s;
}
