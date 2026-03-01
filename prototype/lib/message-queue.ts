import { EventEmitter } from "events";

export interface QueuedMessage {
  source: string;        // e.g. "user", "agent:frontend-builder", "system"
  content: string;       // the message text
  timestamp: number;
  metadata?: Record<string, any>;  // e.g. { agentId, sessionId, toolCall }
}

export class MessageQueue extends EventEmitter {
  private queue: QueuedMessage[] = [];

  enqueue(msg: QueuedMessage): void {
    this.queue.push(msg);
    this.emit("message", msg);
  }

  drain(): QueuedMessage[] {
    const messages = this.queue;
    this.queue = [];
    return messages;
  }

  peek(): QueuedMessage[] {
    return [...this.queue];
  }

  get length(): number {
    return this.queue.length;
  }
}
