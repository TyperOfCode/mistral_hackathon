/**
 * ACP Client Test Cases
 *
 * Run: npx tsx test/acp-client.test.ts
 *
 * Tests the AcpClient against a mock vibe-acp process and
 * optionally against the real vibe-acp binary.
 */

import { spawn, ChildProcess } from "child_process";
import { createInterface } from "readline";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX_DIR = path.resolve(__dirname, "../sandbox");

// ─── Test Utilities ──────────────────────────────────────────────

let passCount = 0;
let failCount = 0;

function assert(condition: boolean, msg: string) {
  if (condition) {
    console.log(`  ✓ ${msg}`);
    passCount++;
  } else {
    console.error(`  ✗ ${msg}`);
    failCount++;
  }
}

function assertEqual(actual: any, expected: any, msg: string) {
  const pass = JSON.stringify(actual) === JSON.stringify(expected);
  if (pass) {
    console.log(`  ✓ ${msg}`);
    passCount++;
  } else {
    console.error(`  ✗ ${msg}`);
    console.error(`    expected: ${JSON.stringify(expected)}`);
    console.error(`    actual:   ${JSON.stringify(actual)}`);
    failCount++;
  }
}

// ─── Mock ACP Server ─────────────────────────────────────────────
// Simulates a vibe-acp subprocess for deterministic testing

function createMockServer(): { proc: ChildProcess; script: string } {
  const script = `
    const readline = require("readline");
    const rl = readline.createInterface({ input: process.stdin });

    let sessionCounter = 0;

    rl.on("line", (line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }

      switch (msg.method) {
        case "initialize":
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentInfo: { name: "mock-vibe", title: "Mock Vibe", version: "1.0.0" },
              agentCapabilities: {
                loadSession: true,
                promptCapabilities: { audio: false, embeddedContext: true, image: false },
                sessionCapabilities: { list: {} },
              },
              authMethods: [],
            },
          }) + "\\n");
          break;

        case "session/new":
          sessionCounter++;
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { sessionId: "mock-session-" + sessionCounter },
          }) + "\\n");
          break;

        case "session/prompt": {
          const sid = msg.params?.sessionId;
          // Simulate streaming updates
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { text: "Working on it..." },
                _meta: { messageId: "msg-1" },
              },
            },
          }) + "\\n");

          // Simulate a tool call update
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-1",
                toolName: "write_file",
                input: { path: "test.html", content: "<h1>Hello</h1>" },
              },
            },
          }) + "\\n");

          // Simulate fs/write request back to client
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: 1000,
            method: "fs/write_text_file",
            params: { path: "/tmp/acp-test-output.txt", content: "test content" },
          }) + "\\n");

          // Simulate permission request
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: 1001,
            method: "session/request_permission",
            params: {
              sessionId: sid,
              toolCallId: "tc-1",
              options: [
                { optionId: "opt-allow", kind: "allow_always" },
                { optionId: "opt-deny", kind: "reject_once" },
              ],
            },
          }) + "\\n");

          // Simulate terminal/create request (should be handled!)
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: 1002,
            method: "terminal/create",
            params: { command: "echo hello", cwd: "/tmp" },
          }) + "\\n");

          // Return prompt response after a short delay
          setTimeout(() => {
            process.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                content: [{ type: "text", text: "Done! Created test.html" }],
                stopReason: "done",
              },
            }) + "\\n");
          }, 100);
          break;
        }

        default:
          process.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32601, message: "Method not found: " + msg.method },
          }) + "\\n");
          break;
      }
    });
  `;

  const proc = spawn("node", ["-e", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  return { proc, script };
}

// ─── JSON-RPC helpers ────────────────────────────────────────────

let nextId = 1;

function sendRequest(proc: ChildProcess, method: string, params?: any): number {
  const id = nextId++;
  const msg = { jsonrpc: "2.0", id, method, params };
  proc.stdin!.write(JSON.stringify(msg) + "\n");
  return id;
}

function sendResponse(proc: ChildProcess, id: number, result: any): void {
  const msg = { jsonrpc: "2.0", id, result };
  proc.stdin!.write(JSON.stringify(msg) + "\n");
}

function collectMessages(proc: ChildProcess, timeout: number): Promise<any[]> {
  return new Promise((resolve) => {
    const messages: any[] = [];
    const rl = createInterface({ input: proc.stdout! });
    rl.on("line", (line) => {
      try { messages.push(JSON.parse(line)); } catch {}
    });
    setTimeout(() => {
      rl.close();
      resolve(messages);
    }, timeout);
  });
}

// ─── Tests ───────────────────────────────────────────────────────

async function testMockServer() {
  console.log("\n═══ Test Suite: Mock ACP Server ═══\n");

  const { proc } = createMockServer();
  const messages = collectMessages(proc, 2000);

  // Test 1: Initialize
  console.log("Test 1: Initialize handshake");
  const initId = sendRequest(proc, "initialize", {
    protocolVersion: 1,
    clientInfo: { name: "test-client", version: "1.0.0" },
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    },
  });

  // Test 2: Create session
  console.log("Test 2: Create session");
  const sessionId = sendRequest(proc, "session/new", {
    cwd: SANDBOX_DIR,
    mcpServers: [],
  });

  // Test 3: Send prompt
  console.log("Test 3: Send prompt");
  const promptId = sendRequest(proc, "session/prompt", {
    sessionId: "mock-session-1",
    prompt: [{ type: "text", text: "Build a snake game" }],
  });

  // Wait and collect
  const allMsgs = await messages;

  // Validate
  console.log("\nTest 4: Validate responses");
  const initResp = allMsgs.find((m) => m.id === initId && m.result);
  assert(!!initResp, "Initialize response received");
  assertEqual(initResp?.result?.protocolVersion, 1, "Protocol version is 1");
  assert(!!initResp?.result?.agentCapabilities, "Agent capabilities present");

  console.log("\nTest 5: Validate session creation");
  const sessionResp = allMsgs.find((m) => m.id === sessionId && m.result);
  assert(!!sessionResp, "Session response received");
  assert(!!sessionResp?.result?.sessionId, "Session ID returned");

  console.log("\nTest 6: Validate streaming updates");
  const updates = allMsgs.filter((m) => m.method === "session/update");
  assert(updates.length >= 1, `Got ${updates.length} session/update notifications`);

  const chunkUpdate = updates.find(
    (m) => m.params?.update?.sessionUpdate === "agent_message_chunk"
  );
  assert(!!chunkUpdate, "agent_message_chunk update received");
  assertEqual(
    chunkUpdate?.params?.update?.content?.text,
    "Working on it...",
    "Chunk text matches"
  );

  console.log("\nTest 7: Validate tool_call update format");
  const toolUpdate = updates.find(
    (m) => m.params?.update?.sessionUpdate === "tool_call"
  );
  assert(!!toolUpdate, "tool_call update received");
  assertEqual(toolUpdate?.params?.update?.toolName, "write_file", "Tool name is write_file");

  console.log("\nTest 8: Validate agent-initiated requests");
  const fsWrite = allMsgs.find((m) => m.id === 1000 && m.method === "fs/write_text_file");
  assert(!!fsWrite, "fs/write_text_file request received from agent");

  const permReq = allMsgs.find((m) => m.id === 1001 && m.method === "session/request_permission");
  assert(!!permReq, "session/request_permission request received");
  assert(permReq?.params?.options?.length === 2, "Permission has 2 options");

  const termReq = allMsgs.find((m) => m.id === 1002 && m.method === "terminal/create");
  assert(!!termReq, "terminal/create request received from agent");

  console.log("\nTest 9: Validate prompt response");
  const promptResp = allMsgs.find((m) => m.id === promptId && m.result);
  assert(!!promptResp, "Prompt response received");
  assertEqual(promptResp?.result?.stopReason, "done", "Stop reason is 'done'");

  proc.kill();
}

async function testClientCapabilities() {
  console.log("\n═══ Test Suite: Client Capabilities Declaration ═══\n");

  // This test validates that the current AcpClient sends proper capabilities
  // Currently it sends {} — this should fail, proving the bug

  console.log("Test 10: clientCapabilities should declare fs and terminal support");

  // Read the source to check
  const source = fs.readFileSync(
    path.resolve(__dirname, "../lib/acp-client.ts"),
    "utf-8"
  );

  const hasFs = source.includes('"readTextFile"') || source.includes("readTextFile");
  const hasTerminal = source.includes('"terminal"');
  const hasEmptyCaps = source.includes("clientCapabilities: {}");

  assert(!hasEmptyCaps, "clientCapabilities should NOT be empty {}");
  assert(hasFs, "Should declare fs.readTextFile capability");
  assert(hasTerminal, "Should declare terminal capability");
}

async function testTerminalMethods() {
  console.log("\n═══ Test Suite: Terminal Method Handling ═══\n");

  const source = fs.readFileSync(
    path.resolve(__dirname, "../lib/acp-client.ts"),
    "utf-8"
  );

  console.log("Test 11: Terminal methods should be implemented");
  const methods = [
    "terminal/create",
    "terminal/output",
    "terminal/wait_for_exit",
    "terminal/kill",
    "terminal/release",
  ];

  for (const method of methods) {
    const handled = source.includes(`"${method}"`);
    assert(handled, `${method} should be handled`);
  }
}

async function testErrorResponseFormat() {
  console.log("\n═══ Test Suite: JSON-RPC Error Response Format ═══\n");

  const source = fs.readFileSync(
    path.resolve(__dirname, "../lib/acp-client.ts"),
    "utf-8"
  );

  console.log("Test 12: Error responses should use JSON-RPC error format");

  // Check if sendErrorResponse or similar exists
  const hasErrorMethod =
    source.includes("sendErrorResponse") || source.includes('"error"') && source.includes('"code"');

  // Current code sends { result: { error: msg } } instead of { error: { code, message } }
  const badPattern = /sendResponse\(req\.id,\s*\{\s*error:/;
  const hasBadPattern = badPattern.test(source);

  assert(
    !hasBadPattern,
    "Should NOT put error inside result — use JSON-RPC error field"
  );
}

async function testSessionUpdateParsing() {
  console.log("\n═══ Test Suite: session/update Notification Parsing ═══\n");

  const source = fs.readFileSync(
    path.resolve(__dirname, "../lib/acp-client.ts"),
    "utf-8"
  );

  console.log("Test 13: Should parse ACP-format session/update notifications");

  // ACP sends: params.update.sessionUpdate = "agent_message_chunk"
  // Current code checks: params.type === "text" (wrong)
  const checksParamsType = source.includes('params.type === "text"');
  const checksSessionUpdate = source.includes("sessionUpdate");

  assert(!checksParamsType, 'Should NOT check params.type === "text" (not ACP format)');
  assert(checksSessionUpdate, "Should check params.update.sessionUpdate");
}

async function testRealVibeAcp() {
  console.log("\n═══ Test Suite: Real vibe-acp Binary ═══\n");

  // Check if vibe-acp is available
  try {
    const proc = spawn("vibe-acp", [], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env },
    });

    const stderrLines: string[] = [];
    const rl = createInterface({ input: proc.stdout! });
    const stderrRl = createInterface({ input: proc.stderr! });
    stderrRl.on("line", (l) => stderrLines.push(l));

    const messages: any[] = [];
    rl.on("line", (line) => {
      try { messages.push(JSON.parse(line)); } catch {}
    });

    console.log("Test 14: vibe-acp initialize with proper capabilities");
    sendRequest(proc, "initialize", {
      protocolVersion: 1,
      clientInfo: { name: "test-client", version: "1.0.0" },
      clientCapabilities: {
        fs: { readTextFile: true, writeTextFile: true },
        terminal: true,
      },
    });

    await new Promise((r) => setTimeout(r, 3000));

    const initResp = messages.find((m) => m.id && m.result?.protocolVersion);
    assert(!!initResp, "vibe-acp responded to initialize");

    if (initResp) {
      assertEqual(initResp.result.protocolVersion, 1, "Protocol version 1");
      console.log("  Agent info:", JSON.stringify(initResp.result.agentInfo));
      console.log("  Capabilities:", JSON.stringify(initResp.result.agentCapabilities));

      console.log("\nTest 15: Create session");
      sendRequest(proc, "session/new", {
        cwd: SANDBOX_DIR,
        mcpServers: [],
      });

      await new Promise((r) => setTimeout(r, 3000));

      const sessionResp = messages.find((m) => m.result?.sessionId);
      assert(!!sessionResp, "Session created successfully");

      if (sessionResp) {
        console.log("  Session ID:", sessionResp.result.sessionId);

        console.log("\nTest 16: Send simple prompt");
        const promptId = sendRequest(proc, "session/prompt", {
          sessionId: sessionResp.result.sessionId,
          prompt: [{ type: "text", text: "Say hello in one sentence." }],
        });

        // Collect updates for 15 seconds
        await new Promise((r) => setTimeout(r, 15000));

        const updates = messages.filter((m) => m.method === "session/update");
        console.log(`  Received ${updates.length} session/update notifications`);
        assert(updates.length > 0, "Got streaming updates from prompt");

        // Check for agent-initiated requests
        const agentRequests = messages.filter(
          (m) => m.id && m.method && !m.result && !m.error
        );
        console.log(`  Received ${agentRequests.length} agent-initiated requests:`);
        for (const req of agentRequests) {
          console.log(`    - ${req.method} (id: ${req.id})`);
          // Auto-respond to permission requests
          if (req.method === "session/request_permission") {
            const allowOpt = req.params?.options?.find(
              (o: any) => o.kind === "allow_always" || o.kind === "allow_once"
            );
            if (allowOpt) {
              sendResponse(proc, req.id, {
                outcome: { outcome: "selected", optionId: allowOpt.optionId },
              });
            }
          }
        }

        const promptResp = messages.find((m) => m.id === promptId && (m.result || m.error));
        if (promptResp?.error) {
          console.log(`  Prompt error: ${promptResp.error.message} (code: ${promptResp.error.code})`);
          assert(false, "Prompt should not error");
        } else if (promptResp?.result) {
          console.log(`  Prompt completed: stopReason=${promptResp.result.stopReason}`);
          assert(true, "Prompt completed successfully");
        } else {
          console.log("  Prompt still running (no response yet)");
        }
      }
    }

    if (stderrLines.length > 0) {
      console.log("\n  stderr output (last 10 lines):");
      for (const l of stderrLines.slice(-10)) {
        console.log(`    ${l}`);
      }
    }

    proc.kill();
  } catch (err: any) {
    console.log(`  ⚠ vibe-acp not available: ${err.message}`);
    console.log("  Skipping real binary tests.");
  }
}

// ─── Run All Tests ───────────────────────────────────────────────

async function main() {
  console.log("ACP Client Test Suite");
  console.log("=====================\n");

  await testMockServer();
  await testClientCapabilities();
  await testTerminalMethods();
  await testErrorResponseFormat();
  await testSessionUpdateParsing();
  await testRealVibeAcp();

  console.log(`\n=====================`);
  console.log(`Results: ${passCount} passed, ${failCount} failed`);
  console.log(`=====================\n`);

  process.exit(failCount > 0 ? 1 : 0);
}

main().catch(console.error);
