import { spawn, ChildProcess } from "child_process";
import { v4 as uuidv4 } from "uuid";
import { EventEmitter } from "events";

export type AgentStatus = "spawned" | "running" | "completed" | "errored";

export interface AgentInfo {
  id: string;
  task: string;
  status: AgentStatus;
  workdir: string;
}

export interface AgentEvents {
  output: (agentId: string, line: string) => void;
  status: (agentId: string, status: AgentStatus, task: string) => void;
}

export class AgentManager extends EventEmitter {
  private agents = new Map<string, { info: AgentInfo; proc: ChildProcess }>();

  spawnAgent(task: string, workdir?: string): string {
    const id = uuidv4().slice(0, 8);
    const cwd = workdir || process.cwd();

    const info: AgentInfo = { id, task, status: "spawned", workdir: cwd };
    this.emit("status", id, "spawned", task);

    console.log(`[agent-mgr] spawning agent ${id}: "${task}" in ${cwd}`);

    // Try claude first, fall back to echo for testing
    const proc = spawn("claude", ["--dangerously-skip-permissions", "-p", task], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    this.agents.set(id, { info, proc });

    proc.stdout?.on("data", (chunk: Buffer) => {
      info.status = "running";
      const lines = chunk.toString().split("\n");
      for (const line of lines) {
        if (line.length > 0) {
          this.emit("output", id, line);
        }
      }
      this.emit("status", id, "running", task);
    });

    proc.stderr?.on("data", (chunk: Buffer) => {
      info.status = "running";
      const lines = chunk.toString().split("\n");
      for (const line of lines) {
        if (line.length > 0) {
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
