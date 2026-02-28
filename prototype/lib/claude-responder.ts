import { EventEmitter } from "events";
import { spawn, type ChildProcess } from "child_process";
import path from "path";
import { fileURLToPath } from "url";

export class ClaudeResponder extends EventEmitter {
  private proc: ChildProcess | null = null;
  private emittedLength: number = 0;

  send(prompt: string): void {
    this.abort();

    this.emittedLength = 0;
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const sandboxDir = path.resolve(__dirname, "..", "sandbox");
    const args = ["-p", prompt, "--output-format", "stream-json", "--verbose"];
    console.log("[claude-responder] spawning: claude", args.map(a => a.length > 60 ? a.slice(0, 60) + "..." : a).join(" "));
    console.log("[claude-responder] cwd:", sandboxDir);
    const proc = spawn(
      "claude",
      args,
      { stdio: ["ignore", "pipe", "pipe"], shell: true, cwd: sandboxDir }
    );
    this.proc = proc;

    console.log("[claude-responder] process spawned, pid:", proc.pid);
    this.emit("start");

    let lineBuf = "";
    let lineCount = 0;

    proc.stdout!.on("data", (chunk: Buffer) => {
      const chunkStr = chunk.toString();
      console.log("[claude-responder] stdout chunk (" + chunkStr.length + " bytes):", chunkStr.slice(0, 200));
      lineBuf += chunkStr;
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        lineCount++;
        try {
          const obj = JSON.parse(trimmed);
          console.log("[claude-responder] parsed JSON line #" + lineCount + " type=" + obj.type);
          this.handleEvent(obj);
        } catch {
          console.log("[claude-responder] non-JSON line #" + lineCount + ":", trimmed.slice(0, 100));
        }
      }
    });

    proc.stderr!.on("data", (chunk: Buffer) => {
      console.error("[claude-responder] stderr:", chunk.toString());
    });

    proc.on("close", (code, signal) => {
      console.log("[claude-responder] process closed, code:", code, "signal:", signal, "totalLines:", lineCount);
      if (this.proc !== proc) {
        console.log("[claude-responder] ignoring close — process was already replaced/aborted");
        return;
      }
      this.proc = null;
      if (code === 0) {
        console.log("[claude-responder] emitting 'done'");
        this.emit("done");
      } else {
        console.error("[claude-responder] emitting 'error' — exit code:", code);
        this.emit("error", new Error(`claude exited with code ${code}`));
      }
    });

    proc.on("error", (err) => {
      console.error("[claude-responder] process spawn error:", err.message);
      if (this.proc !== proc) return;
      this.proc = null;
      this.emit("error", err);
    });
  }

  abort(): void {
    if (this.proc) {
      console.log("[claude-responder] aborting process pid:", this.proc.pid);
      const old = this.proc;
      this.proc = null;
      old.kill("SIGTERM");
      this.emit("aborted");
    }
  }

  private handleEvent(obj: any): void {
    console.log("[claude-responder] handleEvent type=" + obj.type);

    // "assistant" event — contains message.content with accumulated text
    if (obj.type === "assistant" && obj.message?.content) {
      let fullText = "";
      for (const block of obj.message.content) {
        if (block.type === "text" && block.text) {
          fullText += block.text;
        }
      }
      // Only emit the new portion (delta) since last assistant event
      if (fullText.length > this.emittedLength) {
        const delta = fullText.slice(this.emittedLength);
        this.emittedLength = fullText.length;
        console.log("[claude-responder] emitting delta (" + delta.length + " chars):", JSON.stringify(delta).slice(0, 120));
        this.emit("delta", delta);
      } else {
        console.log("[claude-responder] assistant event but no new text (emitted=" + this.emittedLength + " full=" + fullText.length + ")");
      }
      return;
    }

    // "result" event — fallback: emit result text if we haven't emitted anything yet
    if (obj.type === "result") {
      const resultText = obj.result || "";
      if (this.emittedLength === 0 && resultText.length > 0) {
        console.log("[claude-responder] emitting result text as delta (" + resultText.length + " chars)");
        this.emittedLength = resultText.length;
        this.emit("delta", resultText);
      } else {
        console.log("[claude-responder] result event, already emitted " + this.emittedLength + " chars, skipping");
      }
      return;
    }

    // content_block_delta — in case Claude CLI ever sends these
    if (obj.type === "content_block_delta") {
      if (obj.delta?.type === "text_delta" && obj.delta.text) {
        console.log("[claude-responder] content_block_delta:", JSON.stringify(obj.delta.text).slice(0, 80));
        this.emit("delta", obj.delta.text);
      }
      return;
    }

    console.log("[claude-responder] unhandled event type:", obj.type);
  }
}
