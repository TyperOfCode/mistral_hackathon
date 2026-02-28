import { spawn, ChildProcess } from "child_process";
import { EventEmitter } from "events";
import { createInterface } from "readline";
import fs from "fs";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: number;
  method: string;
  params?: Record<string, any>;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: number;
  result?: any;
  error?: { code: number; message: string; data?: any };
}

interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: Record<string, any>;
}

type JsonRpcMessage = JsonRpcResponse | JsonRpcNotification | (JsonRpcRequest & { id: number });

export class AcpClient extends EventEmitter {
  private name: string;
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

  constructor(name: string) {
    super();
    this.name = name;
  }

  async initialize(): Promise<void> {
    this.proc = spawn("vibe-acp", [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    this.proc.on("error", (err) => {
      console.error(`[acp:${this.name}] process error:`, err.message);
      this.emit("error", err);
      this.emit("status", "errored");
    });

    this.proc.on("close", (code) => {
      console.log(`[acp:${this.name}] process exited with code ${code}`);
      this.emit("status", code === 0 ? "completed" : "errored");
      // Reject any pending requests
      for (const [id, { reject }] of this.pending) {
        reject(new Error(`Process exited with code ${code}`));
      }
      this.pending.clear();
      this.proc = null;
    });

    // Read stderr for logs
    if (this.proc.stderr) {
      const stderrRl = createInterface({ input: this.proc.stderr });
      stderrRl.on("line", (line) => {
        if (line.trim()) {
          console.log(`[acp:${this.name}:stderr] ${line}`);
        }
      });
    }

    // Read stdout line-by-line for JSON-RPC messages
    const rl = createInterface({ input: this.proc.stdout! });
    rl.on("line", (line) => {
      if (!line.trim()) return;
      try {
        const msg: JsonRpcMessage = JSON.parse(line);
        this.handleMessage(msg);
      } catch {
        // Non-JSON line — log and ignore
        console.log(`[acp:${this.name}:stdout] ${line}`);
      }
    });

    // Send initialize request (ACP protocol version 1)
    const result = await this.sendRequest("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "misty-orchestrator", version: "1.0.0" },
      clientCapabilities: {},
    });

    console.log(`[acp:${this.name}] initialized:`, JSON.stringify(result));
  }

  async createSession(cwd: string): Promise<string> {
    const result = await this.sendRequest("session/new", {
      cwd,
      mcpServers: [],
    });
    const sessionId = result?.sessionId || result?.id || "default";
    console.log(`[acp:${this.name}] session created: ${sessionId}`);
    return sessionId;
  }

  async prompt(sessionId: string, text: string): Promise<void> {
    // prompt is a notification — we don't wait for a direct response
    // Instead updates come as session/update notifications
    await this.sendRequest("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });
  }

  close(): void {
    if (this.proc) {
      this.proc.kill("SIGTERM");
      this.proc = null;
    }
    this.pending.clear();
  }

  private sendRequest(method: string, params?: Record<string, any>): Promise<any> {
    return new Promise((resolve, reject) => {
      if (!this.proc || !this.proc.stdin) {
        return reject(new Error("Process not running"));
      }

      const id = this.nextId++;
      const request: JsonRpcRequest = {
        jsonrpc: "2.0",
        id,
        method,
        params,
      };

      this.pending.set(id, { resolve, reject });

      const line = JSON.stringify(request) + "\n";
      this.proc.stdin.write(line, (err) => {
        if (err) {
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  private sendResponse(id: number, result: any): void {
    if (!this.proc || !this.proc.stdin) return;

    const response: JsonRpcResponse = {
      jsonrpc: "2.0",
      id,
      result,
    };

    const line = JSON.stringify(response) + "\n";
    this.proc.stdin.write(line);
  }

  private handleMessage(msg: JsonRpcMessage): void {
    // Response to one of our requests
    if ("id" in msg && ("result" in msg || "error" in msg)) {
      const resp = msg as JsonRpcResponse;
      const pending = this.pending.get(resp.id);
      if (pending) {
        this.pending.delete(resp.id);
        if (resp.error) {
          pending.reject(new Error(resp.error.message));
        } else {
          pending.resolve(resp.result);
        }
      }
      return;
    }

    // Incoming request from the agent (needs a response)
    if ("id" in msg && "method" in msg) {
      const req = msg as JsonRpcRequest & { id: number };
      this.handleIncomingRequest(req);
      return;
    }

    // Notification from the agent (no response needed)
    if ("method" in msg && !("id" in msg)) {
      const notif = msg as JsonRpcNotification;
      this.handleNotification(notif);
      return;
    }
  }

  private handleIncomingRequest(req: JsonRpcRequest & { id: number }): void {
    switch (req.method) {
      case "session/request_permission": {
        // Auto-approve all permissions — sandboxed environment
        const options = req.params?.options || [];
        const allowOption = options.find(
          (o: any) => o.kind === "allow_always" || o.kind === "allow_once"
        );
        if (allowOption) {
          this.sendResponse(req.id, {
            outcome: { outcome: "selected", optionId: allowOption.optionId },
          });
        } else {
          // No allow option available — cancel
          this.sendResponse(req.id, {
            outcome: { outcome: "cancelled" },
          });
        }
        break;
      }

      case "fs/read_text_file":
        try {
          const content = fs.readFileSync(req.params?.path, "utf-8");
          this.sendResponse(req.id, { content });
        } catch (err: any) {
          this.sendResponse(req.id, { error: err.message });
        }
        break;

      case "fs/write_text_file":
        try {
          fs.writeFileSync(req.params?.path, req.params?.content);
          this.sendResponse(req.id, { success: true });
        } catch (err: any) {
          this.sendResponse(req.id, { error: err.message });
        }
        break;

      default:
        console.log(`[acp:${this.name}] unhandled request: ${req.method}`);
        this.sendResponse(req.id, { error: `Unsupported method: ${req.method}` });
        break;
    }
  }

  private handleNotification(notif: JsonRpcNotification): void {
    const params = notif.params || {};

    switch (notif.method) {
      case "session/update": {
        // Forward all session updates
        this.emit("update", params);

        // Aggregate text from update chunks
        if (params.type === "text" && params.text) {
          this.emit("message", params.text);
        }

        // Tool call notifications
        if (params.type === "tool_call" || params.toolName) {
          this.emit("tool_call", {
            name: params.toolName || params.name || "unknown",
            input: params.toolInput || params.input || "",
          });
        }

        break;
      }

      case "session/status": {
        const status = params.status || "unknown";
        this.emit("status", status);

        // If completed, emit the final message
        if (status === "completed" && params.text) {
          this.emit("message", params.text);
        }
        break;
      }

      case "session/message": {
        if (params.text) {
          this.emit("message", params.text);
        }
        break;
      }

      default:
        console.log(`[acp:${this.name}] unhandled notification: ${notif.method}`, params);
        break;
    }
  }
}
