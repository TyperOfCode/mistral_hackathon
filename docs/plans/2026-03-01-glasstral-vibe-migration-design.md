# Glasstral: Vibe CLI Migration Implementation Plan

> **For Claude:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Migrate from `claude` CLI to Mistral `vibe` CLI, add LLM-driven project management with a JSON registry, and rename everything to Glasstral.

**Architecture:** The orchestrator (Mistral Large) receives voice transcriptions and uses three tools — `createProject`, `resumeProject`, `switchActiveAgent` — to manage Vibe coding agents. A `sandbox/projects.json` file tracks all projects. The agent manager spawns `vibe -p <task> --output streaming` and parses structured JSON output line-by-line.

**Tech Stack:** Node.js, TypeScript, Mistral Large (orchestrator), Mistral Vibe CLI (agents), WebSocket, Vercel AI SDK

---

### Task 1: Create Project Registry

**Files:**
- Create: `prototype/lib/project-registry.ts`
- Create: `prototype/sandbox/projects.json` (seed file)

**Step 1: Create the seed `projects.json`**

Create `prototype/sandbox/projects.json`:
```json
{
  "projects": []
}
```

**Step 2: Create `project-registry.ts`**

Create `prototype/lib/project-registry.ts` — uses `execFileSync` (not `exec`) for git init to avoid shell injection:
```typescript
import fs from "fs";
import path from "path";
import { randomUUID } from "crypto";
import { execFileSync } from "child_process";

export interface Project {
  id: string;
  name: string;
  description: string;
  path: string;
  createdAt: string;
  lastSessionId: string | null;
}

interface Registry {
  projects: Project[];
}

const SANDBOX_DIR = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../sandbox"
);
const REGISTRY_PATH = path.join(SANDBOX_DIR, "projects.json");

function readRegistry(): Registry {
  try {
    const data = fs.readFileSync(REGISTRY_PATH, "utf-8");
    return JSON.parse(data);
  } catch {
    return { projects: [] };
  }
}

function writeRegistry(registry: Registry): void {
  fs.writeFileSync(REGISTRY_PATH, JSON.stringify(registry, null, 2));
}

export function listProjects(): Project[] {
  return readRegistry().projects;
}

export function getProject(id: string): Project | undefined {
  return readRegistry().projects.find((p) => p.id === id);
}

export function createProject(name: string, description: string): Project {
  const registry = readRegistry();
  const projectDir = path.join(SANDBOX_DIR, name);

  fs.mkdirSync(projectDir, { recursive: true });
  execFileSync("git", ["init"], { cwd: projectDir, stdio: "ignore" });

  const project: Project = {
    id: randomUUID().slice(0, 8),
    name,
    description,
    path: projectDir,
    createdAt: new Date().toISOString(),
    lastSessionId: null,
  };

  registry.projects.push(project);
  writeRegistry(registry);

  return project;
}

export function updateProjectSession(id: string, sessionId: string): void {
  const registry = readRegistry();
  const project = registry.projects.find((p) => p.id === id);
  if (project) {
    project.lastSessionId = sessionId;
    writeRegistry(registry);
  }
}
```

**Step 3: Commit**

```bash
git add prototype/lib/project-registry.ts prototype/sandbox/projects.json
git commit -m "feat: add project registry with JSON storage"
```

---

### Task 2: Rewrite Agent Manager for Vibe CLI

**Files:**
- Modify: `prototype/lib/agent-manager.ts` (full rewrite)

**Step 1: Rewrite `agent-manager.ts`**

Replace entire contents of `prototype/lib/agent-manager.ts`:
```typescript
import { spawn, ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import { createInterface } from "readline";

export type AgentStatus = "spawned" | "running" | "completed" | "errored";

export interface AgentInfo {
  id: string;
  task: string;
  status: AgentStatus;
  workdir: string;
  projectId: string | null;
  sessionId: string | null;
}

export interface VibeMessage {
  role: string;
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
}

export class AgentManager extends EventEmitter {
  private agents = new Map<
    string,
    { info: AgentInfo; proc: ChildProcess }
  >();

  spawnAgent(
    task: string,
    workdir: string,
    opts?: { projectId?: string; resumeSessionId?: string }
  ): string {
    const id = randomUUID().slice(0, 8);

    const info: AgentInfo = {
      id,
      task,
      status: "spawned",
      workdir,
      projectId: opts?.projectId ?? null,
      sessionId: null,
    };
    this.emit("status", id, "spawned", task);

    console.log(`[agent-mgr] spawning vibe agent ${id}: "${task}" in ${workdir}`);

    const args = ["-p", task, "--workdir", workdir, "--output", "streaming"];

    if (opts?.resumeSessionId) {
      args.push("--resume", opts.resumeSessionId);
    }

    const proc = spawn("vibe", args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    this.agents.set(id, { info, proc });

    // Parse streaming JSON output line-by-line
    const rl = createInterface({ input: proc.stdout! });

    rl.on("line", (line: string) => {
      info.status = "running";

      try {
        const msg: VibeMessage = JSON.parse(line);

        if (msg.content && msg.role === "assistant") {
          this.emit("output", id, msg.content);
        }

        if (msg.tool_calls) {
          for (const tc of msg.tool_calls) {
            this.emit("tool_use", id, tc.function.name, tc.function.arguments);
            this.emit(
              "output",
              id,
              `[tool] ${tc.function.name}: ${truncate(tc.function.arguments, 200)}`
            );
          }
        }

        if (msg.content && msg.role === "system") {
          this.emit("output", id, `[system] ${msg.content}`);
        }
      } catch {
        if (line.trim().length > 0) {
          this.emit("output", id, line);
        }
      }

      this.emit("status", id, "running", task);
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      const lines = chunk.toString().split("\n");
      for (const line of lines) {
        if (line.trim().length > 0) {
          this.emit("output", id, `[stderr] ${line}`);
        }
      }
    });

    proc.on("close", (code: number | null) => {
      const finalStatus: AgentStatus = code === 0 ? "completed" : "errored";
      info.status = finalStatus;
      this.emit("status", id, finalStatus, task);
      console.log(`[agent-mgr] agent ${id} exited with code ${code}`);
    });

    proc.on("error", (err: Error) => {
      info.status = "errored";
      this.emit("output", id, `[error] ${err.message}`);
      this.emit("status", id, "errored", task);
      console.error(`[agent-mgr] agent ${id} error:`, err.message);
    });

    return id;
  }

  getAgent(id: string): AgentInfo | undefined {
    return this.agents.get(id)?.info;
  }

  getAllAgents(): AgentInfo[] {
    return Array.from(this.agents.values()).map((a) => a.info);
  }

  killAgent(id: string): void {
    const entry = this.agents.get(id);
    if (entry) {
      entry.proc.kill("SIGTERM");
    }
  }

  killAll(): void {
    for (const [id, entry] of this.agents) {
      console.log(`[agent-mgr] killing agent ${id}`);
      entry.proc.kill("SIGTERM");
    }
    this.agents.clear();
  }
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + "..." : s;
}
```

**Step 2: Verify it compiles**

Run: `cd prototype && npx tsc --noEmit`

**Step 3: Commit**

```bash
git add prototype/lib/agent-manager.ts
git commit -m "feat: rewrite agent manager for vibe CLI with streaming JSON parsing"
```

---

### Task 3: Update WebSocket Protocol

**Files:**
- Modify: `prototype/lib/ws-protocol.ts` (full rewrite)

**Step 1: Rewrite `ws-protocol.ts`**

Replace entire contents of `prototype/lib/ws-protocol.ts`:
```typescript
import type { Project } from "./project-registry.js";

// Browser -> Server
export type AudioDataMsg = {
  type: "audio_data";
  audio: string; // base64 PCM 16-bit 16kHz mono
};

export type ClientMsg = AudioDataMsg;

// Server -> Browser
export type TranscriptionMsg = {
  type: "transcription";
  kind: "partial" | "final";
  text: string;
};

export type AgentOutputMsg = {
  type: "agent_output";
  agentId: string;
  line: string;
};

export type AgentToolUseMsg = {
  type: "agent_tool_use";
  agentId: string;
  toolName: string;
  toolInput: string;
};

export type AgentStatusMsg = {
  type: "agent_status";
  agentId: string;
  status: "spawned" | "running" | "completed" | "errored";
  task?: string;
};

export type OrchestratorMsg = {
  type: "orchestrator_message";
  text: string;
};

export type ProjectCreatedMsg = {
  type: "project_created";
  project: Project;
};

export type ProjectListMsg = {
  type: "project_list";
  projects: Project[];
};

export type ErrorMsg = {
  type: "error";
  text: string;
};

export type ServerMsg =
  | TranscriptionMsg
  | AgentOutputMsg
  | AgentToolUseMsg
  | AgentStatusMsg
  | OrchestratorMsg
  | ProjectCreatedMsg
  | ProjectListMsg
  | ErrorMsg;
```

**Step 2: Commit**

```bash
git add prototype/lib/ws-protocol.ts
git commit -m "feat: add project and tool_use message types to WS protocol"
```

---

### Task 4: Rewrite Orchestrator

**Files:**
- Modify: `prototype/lib/orchestrator.ts` (full rewrite)

**Step 1: Rewrite `orchestrator.ts`**

Replace entire contents of `prototype/lib/orchestrator.ts`:
```typescript
import { streamText, CoreMessage, tool } from "ai";
import { createMistral } from "@ai-sdk/mistral";
import { z } from "zod";
import { AgentManager } from "./agent-manager.js";
import {
  listProjects,
  createProject as createProjectInRegistry,
  getProject,
  type Project,
} from "./project-registry.js";

export interface OrchestratorCallbacks {
  onText: (text: string) => void;
  onSpawnAgent: (agentId: string, task: string) => void;
  onSwitchAgent: (agentId: string) => void;
  onProjectCreated: (project: Project) => void;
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

  private buildSystemPrompt(): string {
    const projects = listProjects();
    const projectList =
      projects.length > 0
        ? JSON.stringify(projects, null, 2)
        : "(none yet)";

    return `You are Glasstral, a voice-controlled AI coding assistant.
You manage coding projects through Mistral Vibe agents.

Current projects:
${projectList}

When the user wants something new built, use createProject to set up a new repo and spawn a Vibe agent.
When they reference an existing project (by name, description, or context), use resumeProject with the project ID.
You can ask clarifying questions when the intent is ambiguous — for example, "I found a calorie tracker project, is that what you mean?"
Use switchActiveAgent when the user wants to see a different agent's output.

Keep responses conversational and brief — they will be spoken aloud via TTS.
One or two sentences max.`;
  }

  async handleTranscription(text: string): Promise<void> {
    console.log(`[orchestrator] processing: "${text}"`);

    this.history.push({ role: "user", content: text });

    if (this.history.length > 20) {
      this.history = this.history.slice(-16);
    }

    try {
      const result = streamText({
        model: this.mistral("mistral-large-latest"),
        system: this.buildSystemPrompt(),
        messages: this.history,
        tools: {
          createProject: tool({
            description:
              "Create a new coding project. Creates a directory in sandbox, initializes a git repo, and spawns a Vibe coding agent to start working on it.",
            parameters: z.object({
              name: z.string().describe("Short kebab-case name for the project folder (e.g. 'calorie-tracker')"),
              description: z.string().describe("Brief description of what the project is"),
              task: z.string().describe("Detailed task prompt for the Vibe coding agent"),
            }),
            execute: async ({ name, description, task }) => {
              const project = createProjectInRegistry(name, description);
              this.callbacks.onProjectCreated(project);
              const agentId = this.agentManager.spawnAgent(task, project.path, {
                projectId: project.id,
              });
              this.callbacks.onSpawnAgent(agentId, task);
              return {
                agentId,
                project: { id: project.id, name: project.name, path: project.path },
                status: "spawned",
              };
            },
          }),
          resumeProject: tool({
            description:
              "Resume work on an existing project. Spawns a Vibe coding agent in the project's directory with an optional session resume.",
            parameters: z.object({
              projectId: z.string().describe("The project ID from the current projects list"),
              task: z.string().describe("What to work on — the new task or feature to add"),
            }),
            execute: async ({ projectId, task }) => {
              const project = getProject(projectId);
              if (!project) {
                return { error: `Project ${projectId} not found` };
              }
              const agentId = this.agentManager.spawnAgent(task, project.path, {
                projectId: project.id,
                resumeSessionId: project.lastSessionId ?? undefined,
              });
              this.callbacks.onSpawnAgent(agentId, task);
              return {
                agentId,
                project: { id: project.id, name: project.name },
                status: "spawned",
              };
            },
          }),
          switchActiveAgent: tool({
            description: "Switch the display to show a specific agent's output.",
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
      this.callbacks.onError(err instanceof Error ? err : new Error(String(err)));
    }
  }
}
```

**Step 2: Verify it compiles**

Run: `cd prototype && npx tsc --noEmit`

**Step 3: Commit**

```bash
git add prototype/lib/orchestrator.ts
git commit -m "feat: orchestrator with createProject/resumeProject tools and Glasstral prompt"
```

---

### Task 5: Update WS Handler

**Files:**
- Modify: `prototype/lib/ws-handler.ts` (full rewrite)

**Step 1: Rewrite `ws-handler.ts`**

Replace entire contents of `prototype/lib/ws-handler.ts`:
```typescript
import WebSocket from "ws";
import { VoxtralClient } from "./voxtral-client.js";
import { Orchestrator } from "./orchestrator.js";
import { AgentManager } from "./agent-manager.js";
import { listProjects } from "./project-registry.js";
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

  // Send current project list on connect
  send({ type: "project_list", projects: listProjects() });

  // --- Agent Manager events ---
  agentManager.on("output", (agentId: string, line: string) => {
    send({ type: "agent_output", agentId, line });
  });

  agentManager.on(
    "tool_use",
    (agentId: string, toolName: string, toolInput: string) => {
      send({ type: "agent_tool_use", agentId, toolName, toolInput });
    }
  );

  agentManager.on("status", (agentId: string, status: any, task: string) => {
    send({ type: "agent_status", agentId, status, task });
  });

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
    onProjectCreated: (project) => {
      send({ type: "project_created", project });
    },
    onError: (err) => {
      send({ type: "error", text: err.message });
    },
  });

  // --- Voxtral STT ---
  const voxtral = new VoxtralClient(apiKey);

  voxtral.on("transcription", (data: { kind: "partial" | "final"; text: string }) => {
    send({ type: "transcription", kind: data.kind, text: data.text });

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
```

**Step 2: Commit**

```bash
git add prototype/lib/ws-handler.ts
git commit -m "feat: ws-handler sends project list on connect and tool_use events"
```

---

### Task 6: Update Frontend

**Files:**
- Modify: `prototype/public/index.html` (rename title)
- Modify: `prototype/public/app.js` (handle new messages, rename comment)

**Step 1: Update `index.html` title**

In `prototype/public/index.html` line 6, change:
```html
  <title>Glasstral</title>
```

**Step 2: Update `app.js`**

Change line 1 comment to:
```javascript
// Glasstral — client-side app
```

Add after line 14 (`let transcriptionFinalTimeout = null;`):
```javascript
  let projects = [];
```

In `handleServerMessage` switch, add new cases after `error` case:
```javascript
      case "agent_tool_use":
        handleAgentToolUse(msg);
        break;
      case "project_created":
        projects.push(msg.project);
        showOrchestrator("New project: " + msg.project.name);
        break;
      case "project_list":
        projects = msg.projects;
        break;
```

Add new function after `handleAgentStatus`:
```javascript
  // --- Agent tool use ---
  function handleAgentToolUse(msg) {
    if (!agents[msg.agentId]) return;

    let label = msg.toolName;
    try {
      const input = JSON.parse(msg.toolInput);
      if (input.file_path) label += ": " + input.file_path;
      else if (input.command) label += ": " + input.command;
      else if (input.path) label += ": " + input.path;
    } catch {}

    agents[msg.agentId].lines.push("> " + label);

    if (agents[msg.agentId].lines.length > 200) {
      agents[msg.agentId].lines = agents[msg.agentId].lines.slice(-200);
    }

    if (msg.agentId === activeAgentId) {
      renderTerminal();
    }
  }
```

**Step 3: Commit**

```bash
git add prototype/public/index.html prototype/public/app.js
git commit -m "feat: frontend handles tool_use and project messages, rename to Glasstral"
```

---

### Task 7: Update server.ts and package.json

**Files:**
- Modify: `prototype/server.ts` (rename log message)
- Modify: `prototype/package.json` (rename package)

**Step 1: In `server.ts` line 89, change log message to:**
```typescript
  console.log(`\n  Glasstral server running at http://localhost:${PORT}\n`);
```

**Step 2: In `package.json` line 2, change name to:**
```json
  "name": "glasstral-prototype",
```

**Step 3: Verify everything compiles**

Run: `cd prototype && npx tsc --noEmit`

**Step 4: Commit**

```bash
git add prototype/server.ts prototype/package.json
git commit -m "chore: rename to Glasstral in server and package"
```

---

### Task 8: Smoke Test

**Step 1: Start the server**

Run: `cd prototype && npm run dev`

Expected: `Glasstral server running at http://localhost:3000`

**Step 2: Verify in browser**

Navigate to `http://localhost:3000`. Check:
- Webcam loads
- WebSocket connects
- Browser receives `project_list` message (Network -> WS tab)
- Title shows "Glasstral"

**Step 3: Test voice command (if API key is valid)**

Speak: "Hey Glasstral, build me a simple to-do list web app"

Expected:
- Transcription shows at bottom
- Orchestrator creates project in `sandbox/`
- `sandbox/projects.json` gets an entry
- Vibe agent spawns and terminal output streams on HUD
