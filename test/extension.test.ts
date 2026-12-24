import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerMemoryExtension } from "../src/extension.ts";

test("registerMemoryExtension wires tools, commands, /note -> search, /timeline, /retro, and cache-stable L0", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-mem-ext-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const projectDir = join(root, "my-project");
  const agentDir = join(root, "pi-agent");
  mkdirSync(projectDir, { recursive: true });

  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const appendedEntries: Array<{ customType: string; data: unknown }> = [];
  const sentMessages: Array<{ message: any; options: any }> = [];
  const sentUserMessages: string[] = [];

  const pi = {
    on: (event: string, handler: any) => {
      handlers.set(event, handler);
      return () => {};
    },
    registerTool: (tool: any) => {
      tools.set(tool.name, tool);
    },
    registerCommand: (name: string, cmd: any) => {
      commands.set(name, cmd);
    },
    appendEntry: (customType: string, data: unknown) => {
      appendedEntries.push({ customType, data });
    },
    sendMessage: (message: any, options: any) => {
      sentMessages.push({ message, options });
    },
    sendUserMessage: (content: string) => {
      sentUserMessages.push(content);
    },
  } as never;

  registerMemoryExtension(pi, { agentDir });

  // Verify tools & commands
  assert.deepEqual(
    Array.from(tools.keys()).sort(),
    [
      "memory_list_sessions",
      "memory_pin",
      "memory_read",
      "memory_resume",
      "memory_search",
      "memory_sql",
    ],
  );
  assert.deepEqual(
    Array.from(commands.keys()).sort(),
    ["memory-resume", "memory-sync", "note", "retro", "timeline"],
  );

  const notifications: Array<{ msg: string; level: string }> = [];
  const ctx = {
    cwd: projectDir,
    hasUI: true,
    ui: {
      notify: (msg: string, level: string) => notifications.push({ msg, level }),
    },
    sessionManager: {
      getSessionId: () => "live-sess-1234",
      getLeafId: () => "leaf-abcd",
      getSessionDir: () => join(agentDir, "sessions", "custom-test"),
    },
  };

  // session_start + stable L0 across turns
  handlers.get("session_start")!({}, ctx);
  const turn1 = handlers.get("before_agent_start")!(
    { systemPrompt: "BASE_PROMPT" },
    ctx,
  );
  const turn2 = handlers.get("before_agent_start")!(
    { systemPrompt: "BASE_PROMPT" },
    ctx,
  );
  assert.ok(turn1?.systemPrompt.includes("<project_memory>"));
  assert.equal(turn1.systemPrompt, turn2.systemPrompt, "L0 suffix must stay stable across turns for prompt cache");

  // /note pins both to Pi JSONL entry and immediately to SQLite
  await commands.get("note")!.handler("decision: 采用 trigram + 短词兜底做中文记忆检索", ctx);
  assert.equal(appendedEntries.length, 1);
  assert.equal(appendedEntries[0]!.customType, "pi-old-school-memory:note");
  assert.match(notifications.at(-1)!.msg, /Pinned \[decision\]/);

  // memory_search immediately finds the pinned note
  const searchRes = await tools.get("memory_search")!.execute(
    "tc-1",
    { query: "中文记忆检索", scope: "note" },
    undefined,
    undefined,
    ctx,
  );
  const parsed = JSON.parse(searchRes.content[0].text);
  assert.equal(parsed.count, 1);
  assert.equal(parsed.hits[0].entryId, "leaf-abcd");

  // /timeline outputs formatted timeline with the pinned note
  await commands.get("timeline")!.handler("20", ctx);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0]!.options.triggerTurn, false);
  assert.match(sentMessages[0]!.message.content, /trigram/);

  // /retro triggers closed-loop investigation prompt
  await commands.get("retro")!.handler("总结检索方案的演进", ctx);
  assert.equal(sentUserMessages.length, 1);
  assert.match(sentUserMessages[0]!, /总结检索方案的演进/);
  assert.match(sentUserMessages[0]!, /memory_list_sessions/);
});
