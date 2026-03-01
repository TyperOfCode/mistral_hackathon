import { EventEmitter } from "events";

export class SilenceDetector extends EventEmitter {
  private buffer: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly delayMs: number;

  constructor(delayMs: number = 1000) {
    super();
    this.delayMs = delayMs;
  }

  feed(text: string): void {
    this.buffer.push(text);
    this.restartTimer();
  }

  reset(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.buffer = [];
  }

  private restartTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
    }
    this.timer = setTimeout(() => {
      const joined = this.buffer.join(" ").trim();
      this.buffer = [];
      this.timer = null;
      if (joined.length > 0) {
        this.emit("silence", joined);
      }
    }, this.delayMs);
  }
}
