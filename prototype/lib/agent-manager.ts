import { spawn, ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { EventEmitter } from "events";
import path from "path";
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

const VIBE_HOME = path.resolve(
  path.dirname(new URL(import.meta.url).pathname),
  "../../vibe-home"
);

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
      env: { ...process.env, VIBE_HOME },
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
