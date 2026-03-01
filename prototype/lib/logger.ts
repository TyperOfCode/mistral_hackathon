import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const LOG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../logs");
fs.mkdirSync(LOG_DIR, { recursive: true });

const logFile = path.join(LOG_DIR, `session-${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`);
const stream = fs.createWriteStream(logFile, { flags: "a" });

export type LogCategory =
  | "inflow"      // messages entering the system (user text, STT, agent reports)
  | "outflow"     // messages leaving to the user (TTS, io_line, images)
  | "llm_request" // what we send to the LLM
  | "llm_response"// text the LLM returns
  | "tool_call"   // tool invocations by the LLM
  | "tool_result" // results returned from tools
  | "agent_event" // agent spawns, status changes, messages
  | "ws_in"       // raw websocket inbound
  | "ws_out"      // raw websocket outbound
  | "system";     // internal lifecycle events

interface LogEntry {
  ts: string;
  category: LogCategory;
  event: string;
  data?: any;
}

function write(entry: LogEntry): void {
  const line = JSON.stringify(entry);
  stream.write(line + "\n");

  // Also pretty-print to console
  const tag = `[${entry.category}]`.padEnd(16);
  const preview = entry.data
    ? " " + truncateForConsole(JSON.stringify(entry.data))
    : "";
  console.log(`${tag} ${entry.event}${preview}`);
}

function truncateForConsole(s: string): string {
  return s.length > 300 ? s.slice(0, 300) + "..." : s;
}

export function log(category: LogCategory, event: string, data?: any): void {
  write({ ts: new Date().toISOString(), category, event, data });
}

console.log(`[logger] logging to ${logFile}`);
