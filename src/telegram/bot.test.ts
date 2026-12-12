import { describe, test, expect, beforeEach } from "bun:test";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { Update } from "grammy/types";
import { createBot, type OcApi } from "./bot";
import type { PromptOpts } from "../opencode/client";
import type { StateStore, OverrideKey } from "../state";
import type { AppConfig } from "../config";

function makeCfg(): AppConfig {
  return {
    telegramToken: "123:test",
    allowedUserIds: [111],
    opencodePort: 4096,
    dbPath: "test.db",
    projects: [{ name: "web", path: "C:/code/web" }],
  };
}

function makeState(): StateStore {
  const pairs = new Set<number>();
  const active = new Map<number, string>();
  const sessions = new Map<string, string>();
  const overrides = new Map<string, string>();
  const dirsArr: string[] = [];
  return {
    isPaired: (c) => pairs.has(c),
    setPairing: (c) => void pairs.add(c),
    getActiveProject: (u) => active.get(u),
    setActiveProject: (u, p) => void active.set(u, p),
    getSession: (u, p) => sessions.get(`${u}:${p}`),
    setSession: (u, p, s) => void sessions.set(`${u}:${p}`, s),
    getOverride: (u, k) => overrides.get(`${u}:${k as OverrideKey}`),
    setOverride: (u, k, v) => void overrides.set(`${u}:${k as OverrideKey}`, v),
    clearOverride: (u, k) => void overrides.delete(`${u}:${k as OverrideKey}`),
    addDir: (p) => void dirsArr.push(p),
    listDirs: () => [...dirsArr],
    close: () => {},
  };
}

function makeClient(): OcApi & { calls: string[]; lastPromptOpts: PromptOpts | undefined } {
  const calls: string[] = [];
  const optsRef = { lastOpts: undefined as PromptOpts | undefined };
  return {
    calls,
    health: async () => { calls.push("health"); return true; },
    createSession: async (d, t) => { calls.push(`createSession:${d}:${t ?? ""}`); return "sess-1"; },
    prompt: async (sid, text, o) => { calls.push(`prompt:${sid}:${text}:${o?.model?.providerID ?? ""}:${o?.agent ?? ""}`); optsRef.lastOpts = o ? { ...o } : undefined; },
    get lastPromptOpts() { return optsRef.lastOpts; },

    abort: async (sid) => { calls.push(`abort:${sid}`); },
    undo: async (sid) => { calls.push(`undo:${sid}`); },
    getDiff: async () => { calls.push("getDiff"); return [{ file: "a.ts", additions: 2, deletions: 1 }]; },
    listModels: async () => { calls.push("listModels"); return [{ providerID: "anthropic", modelID: "claude-sonnet-4" }]; },
    listAgents: async () => { calls.push("listAgents"); return ["build", "plan"]; },
    listSessions: async (d) => { calls.push(`listSessions:${d}`); return [{ id: "sess-a", title: "old title" }, { id: "sess-b", title: "second" }]; },
    listProjects: async () => { calls.push("listProjects"); return [{ id: "p1", worktree: "C:/x" }]; },
    renameSession: async (sid, t) => { calls.push(`rename:${sid}:${t}`); },
    replyPermission: async (s, p, r) => { calls.push(`perm:${s}:${p}:${r}`); },
  };
}

const sent: Array<{ method: string; args: unknown }> = [];

function intercept(bundle: ReturnType<typeof createBot>) {
  bundle.bot.api.config.use(((_prev: unknown, method: string, payload: unknown) => {
    sent.push({ method, args: payload });
    if (method === "getMe") {
      return { ok: true, result: { id: 42, is_bot: true, first_name: "TestBot", username: "testbot", can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false } };
    }
    if (method === "sendMessage") return { ok: true, result: { message_id: 777, date: 0, chat: { id: 1, type: "private" } } };
    return { ok: true, result: true };
  }) as never);
}

function textUpdate(userId: number, chatId: number, text: string): Update {
  const cmdLen = text.split(/\s+/)[0].length;
  return {
    update_id: Math.floor(Math.random() * 1e6),
    message: {
      message_id: Math.floor(Math.random() * 1e6),
      date: 0,
      text,
      entities: text.startsWith("/")
        ? [{ offset: 0, length: cmdLen, type: "bot_command" }]
        : undefined,
      chat: { id: chatId, type: "private", first_name: "T" },
      from: { id: userId, is_bot: false, first_name: "T" },
    },
  } as unknown as Update;
}

function cbUpdate(data: string): Update {
  return {
    update_id: Math.floor(Math.random() * 1e6),
    callback_query: {
      id: "c" + Math.floor(Math.random() * 1e6),
      from: { id: 111, is_bot: false, first_name: "T" } as never,
      data,
      chat_instance: "ci",
      message: { message_id: 777, date: 0, chat: { id: 111, type: "private" }, from: { id: 42, is_bot: true, first_name: "B" } } as never,
    },
  } as unknown as Update;
}

let registeredCommands: unknown;

async function makeSetup() {
  const client = makeClient();
  const state = makeState();
  const cfg = makeCfg();
  const prints: string[] = [];
  const bundle = createBot(cfg, state, client, { print: (s) => prints.push(s) });
  intercept(bundle);
  await bundle.bot.init();
  registeredCommands = sent.find((s) => s.method === "setMyCommands")?.args;
  sent.length = 0;
  return { client, state, cfg, prints, bundle };
}

let ctx: Awaited<ReturnType<typeof makeSetup>>;

beforeEach(async () => {
  sent.length = 0;
  ctx = await makeSetup();
});

describe("bot gate", () => {
  test("prints 6-digit pairing code once", () => {
    expect(ctx.prints.length).toBe(1);
    expect(ctx.prints[0]).toMatch(/^\d{6}$/);
  });

  test("non-allowlisted user is ignored silently", async () => {
    await ctx.bundle.bot.handleUpdate(textUpdate(999, 999, "hello"));
    expect(sent).toEqual([]);
  });

  test("allowed unpaired user gets pairing prompt; /pair wrong then right", async () => {
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "hello"));
    expect(sent.some((s) => s.method === "sendMessage" && JSON.stringify(s.args).includes("Pairing required"))).toBe(true);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/pair 000000"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("Wrong code"))).toBe(true);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, `/pair ${ctx.bundle.pairingCode}`));
    expect(sent.some((s) => JSON.stringify(s.args).includes("Paired"))).toBe(true);
  });
});

describe("bot prompt relay", () => {
  test("plain text creates session, streams deltas, delivers full answer on idle", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "fix the bug"));
    expect(ctx.client.calls.some((c) => c.startsWith("createSession:C:/code/web"))).toBe(true);
    expect(ctx.client.calls.some((c) => c.startsWith("prompt:sess-1:fix the bug"))).toBe(true);
    expect(sent.some((s) => JSON.stringify(s.args).includes("thinking"))).toBe(true);

    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_a1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { part: { sessionID: "sess-1", type: "text", messageID: "msg_a1" }, delta: "hello " } });
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { part: { sessionID: "sess-1", type: "text", messageID: "msg_a1" }, delta: "world" } });
    await Bun.sleep(0);
    expect(sent.filter((s) => s.method === "editMessageText").length).toBeGreaterThanOrEqual(1);
    ctx.bundle.handleEvent({ type: "session.idle", properties: { sessionID: "sess-1" } });
    await Bun.sleep(0);
    const final = sent.find((s) => s.method === "editMessageText" && JSON.stringify(s.args).includes("hello world"));
    expect(final).toBeDefined();
    expect(sent.some((s) => s.method === "sendMessage" && JSON.stringify(s.args).includes("done"))).toBe(false);
  });

  test("model and agent overrides parsed into prompt opts", async () => {
    ctx.state.setPairing(111);
    ctx.state.setOverride(111, "model", "anthropic/claude-sonnet-4");
    ctx.state.setOverride(111, "agent", "build");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    expect(ctx.client.calls.some((c) => c.includes("anthropic") && c.includes("build"))).toBe(true);
  });

  test("relay gives each prompt an OpenCode input ID", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    expect(ctx.client.lastPromptOpts?.inputId).toMatch(/^msg_[a-f0-9]+$/);
  });

  test("session.error finalizes and reports", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({ type: "session.error", properties: { sessionID: "sess-1", message: "boom" } });
    await Bun.sleep(0);
    expect(sent.some((s) => JSON.stringify(s.args).includes("boom"))).toBe(true);
  });

  test("session.error unwraps nested error.data.message (opencode shape)", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({
      type: "session.error",
      properties: {
        sessionID: "sess-1",
        error: { name: "APIError", data: { message: "pre-consume quota failed", statusCode: 403 } },
      },
    });
    await Bun.sleep(0);
    expect(sent.some((s) => JSON.stringify(s.args).includes("pre-consume quota failed"))).toBe(true);
  });

  test("session.error renders sql dumps as friendly storage error", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({
      type: "session.error",
      properties: {
        sessionID: "sess-1",
        message:
          'Failed query: insert into "part" ("id", "message_id") values (?, ?) on conflict do update set "data" = ?params: prt_abc123,msg_xyz',
      },
    });
    await Bun.sleep(0);
    const err = sent.find(
      (s) => s.method === "editMessageText" && JSON.stringify(s.args).includes("storage error"),
    );
    expect(err).toBeDefined();
    const raw = sent.find(
      (s) => s.method === "editMessageText" && JSON.stringify(s.args).includes("prt_abc123"),
    );
    expect(raw).toBeUndefined();
  });
});

describe("bot commands", () => {
  test("/status reports health and overrides", async () => {
    ctx.state.setPairing(111);
    ctx.state.setOverride(111, "thinking", "high");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/status"));
    const msg = sent.find((s) => JSON.stringify(s.args).includes("directory: C:/code/web"));
    expect(msg).toBeDefined();
    expect(JSON.stringify(msg!.args)).toContain("thinking: high");
    expect(JSON.stringify(msg!.args)).toContain("opencode: up");
  });

  test("/think validates values", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/think bogus"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("Usage"))).toBe(true);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/think high"));
    expect(ctx.state.getOverride(111, "thinking")).toBe("high");
  });

  test("/diff formats changes", async () => {
    ctx.state.setPairing(111);
    ctx.state.setSession(111, "C:/code/web", "sess-1");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/diff"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("+2/-1 a.ts"))).toBe(true);
  });

  test("/stop aborts current session", async () => {
    ctx.state.setPairing(111);
    ctx.state.setSession(111, "C:/code/web", "sess-1");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/stop"));
    expect(ctx.client.calls.some((c) => c === "abort:sess-1")).toBe(true);
  });

  test("/new creates fresh session", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/new"));
    expect(ctx.state.getSession(111, "C:/code/web")).toBe("sess-1");
    expect(sent.some((s) => JSON.stringify(s.args).includes("created"))).toBe(true);
  });
});

describe("bot model picker", () => {
  test("/model shows one button per provider, then that provider's models", async () => {
    ctx.state.setPairing(111);
    ctx.client.listModels = async () => [
      { providerID: "openai", modelID: "gpt-5" },
      { providerID: "openai", modelID: "gpt-4o" },
      { providerID: "chatbai", modelID: "glm-5.3-flash" },
    ];
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/model"));
    const kbMsg = sent.find((s) => s.method === "sendMessage" && JSON.stringify(s.args).includes("Pick a provider"));
    expect(kbMsg).toBeDefined();
    const kb = JSON.stringify(kbMsg!.args);
    expect(kb).toContain("openai");
    expect(kb).toContain("chatbai");
    expect(kb).not.toContain("gpt-5");

    const cb: Update = {
      update_id: 9,
      callback_query: {
        id: "c1",
        from: { id: 111, is_bot: false, first_name: "T" } as never,
        data: "prov:openai",
        chat_instance: "ci",
        message: { message_id: 777, date: 0, chat: { id: 111, type: "private" }, from: { id: 42, is_bot: true, first_name: "B" } } as never,
      },
    } as unknown as Update;
    await ctx.bundle.bot.handleUpdate(cb);
    const modelsMsg = sent.filter((s) => s.method === "sendMessage" || s.method === "editMessageText").find((s) => JSON.stringify(s.args).includes("openai/gpt-5"));
    expect(modelsMsg).toBeDefined();
    expect(JSON.stringify(modelsMsg!.args)).toContain("openai/gpt-4o");
  });
});

describe("bot resilience", () => {  test("relay replies with error instead of crashing when createSession fails", async () => {
    const client = makeClient();
    client.createSession = async () => { throw new Error("opencode api error: HTTP 401"); };
    const state = makeState();
    const cfg = makeCfg();
    const bundle = createBot(cfg, state, client, { print: () => {} });
    intercept(bundle);
    await bundle.bot.init();
    sent.length = 0;
    state.setPairing(111);
    await bundle.bot.handleUpdate(textUpdate(111, 111, "hello there"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("could not reach opencode"))).toBe(true);
  });

  test("bot.catch swallows command errors so polling survives", async () => {
    const client = makeClient();
    client.createSession = async () => { throw new Error("opencode api error: HTTP 500"); };
    const state = makeState();
    const cfg = makeCfg();
    const bundle = createBot(cfg, state, client, { print: () => {} });
    intercept(bundle);
    await bundle.bot.init();
    sent.length = 0;
    state.setPairing(111);
    await expect(bundle.bot.handleUpdate(textUpdate(111, 111, "/new"))).resolves.toBeUndefined();
    expect(sent.some((s) => JSON.stringify(s.args).includes("could not reach opencode"))).toBe(true);
  });
});

describe("echo protection + live deltas (v1.18.6 shape)", () => {
  test("user text part.updated does NOT render into the stream", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "what model are u?"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_u1", role: "user" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { sessionID: "sess-1", part: { type: "text", text: "what model are u?", sessionID: "sess-1", messageID: "msg_u1", id: "p1" } } });
    await Bun.sleep(0);
    expect(sent.filter((s) => s.method === "editMessageText").length).toBe(0);
  });

  test("unknown-messageID text part.updated is dropped (echo without role info)", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "hi"));
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { sessionID: "sess-1", part: { type: "text", text: "echo echo", sessionID: "sess-1", messageID: "msg_unknown", id: "p9" } } });
    await Bun.sleep(0);
    expect(sent.filter((s) => s.method === "editMessageText").length).toBe(0);
  });

  test("assistant part.delta streams into the placeholder", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "hi"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_a1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.delta", properties: { sessionID: "sess-1", messageID: "msg_a1", partID: "p2", field: "text", delta: "I am Nemotron" } });
    await Bun.sleep(0);
    expect(sent.some((s) => s.method === "editMessageText" && JSON.stringify(s.args).includes("I am Nemotron"))).toBe(true);
  });

  test("reasoning deltas ignored; assistant snapshot replaces text", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "hi"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_a1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.delta", properties: { sessionID: "sess-1", messageID: "msg_a1", field: "reasoning", delta: "thinking..." } });
    await Bun.sleep(0);
    expect(sent.filter((s) => s.method === "editMessageText").length).toBe(0);
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { sessionID: "sess-1", part: { type: "text", text: "I am Nemotron by NVIDIA", sessionID: "sess-1", messageID: "msg_a1", id: "p2" } } });
    await Bun.sleep(0);
    expect(sent.some((s) => s.method === "editMessageText" && JSON.stringify(s.args).includes("I am Nemotron by NVIDIA"))).toBe(true);
  });
});

describe("bot streaming last mile (real opencode shape)", () => {
  test("message.part.updated without delta renders part.text (real v1.18.6 shape)", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "what model are u"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_m1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "sess-1",
        part: { type: "text", text: "I am Muse Spark 1.2, built by Meta.", sessionID: "sess-1", messageID: "msg_m1", id: "p1" },
      },
    });
    await Bun.sleep(0);
    const edit = sent.find((s) => s.method === "editMessageText");
    expect(edit).toBeDefined();
    expect(JSON.stringify(edit!.args)).toContain("Muse Spark");
  });

  test("message.part.updated with delta still appends (legacy shape)", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_a9", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({
      type: "message.part.updated",
      properties: { part: { sessionID: "sess-1", type: "text", messageID: "msg_a9" }, delta: "hello " },
    });
    await Bun.sleep(0);
    expect(sent.some((s) => s.method === "editMessageText")).toBe(true);
  });

  test("non-text parts (reasoning/step-start) do not render", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    const before = sent.filter((s) => s.method === "editMessageText").length;
    ctx.bundle.handleEvent({
      type: "message.part.updated",
      properties: { sessionID: "sess-1", part: { type: "reasoning", text: "thinking..." } },
    });
    ctx.bundle.handleEvent({
      type: "message.part.updated",
      properties: { sessionID: "sess-1", part: { type: "step-start" } },
    });
    const after = sent.filter((s) => s.method === "editMessageText").length;
    expect(after).toBe(before);
  });
});

describe("session browser", () => {
  test("/cd clears the prior directory and invalidates its session buttons", async () => {
    ctx.cfg.projects.push({ name: "api", path: "C:/code/api" });
    ctx.state.setPairing(111);
    ctx.state.setOverride(111, "workdir", "C:/old");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/session"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("sess:sess-a"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("cd:api"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("sessuse:sess-a"));
    expect(ctx.state.getSession(111, "C:/code/api")).toBeUndefined();
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "run in the selected project"));
    expect(ctx.client.calls).toContain("createSession:C:/code/api:");
  });

  test("/session lists sessions as inline keyboard", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/session"));
    const kbMsg = sent.find((s) => JSON.stringify(s.args).includes("old title"));
    expect(kbMsg).toBeDefined();
    expect(JSON.stringify(kbMsg!.args)).toContain("sess:sess-a");
    expect(JSON.stringify(kbMsg!.args)).toContain("sess:sess-b");
  });

  test("/session with no sessions says so", async () => {
    ctx.state.setPairing(111);
    ctx.client.listSessions = async () => [];
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/session"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("no sessions yet"))).toBe(true);
  });

  test("sessuse makes the tapped session active for the directory", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/session"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("sess:sess-b"));
    sent.length = 0;
    await ctx.bundle.bot.handleUpdate(cbUpdate("sessuse:sess-b"));
    expect(ctx.state.getSession(111, "C:/code/web")).toBe("sess-b");
    expect(sent.some((s) => JSON.stringify(s.args).includes("switched to session"))).toBe(true);
  });

  test("sessinfo shows session details", async () => {
    ctx.state.setPairing(111);
    ctx.state.setSession(111, "C:/code/web", "sess-a");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/session"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("sess:sess-a"));
    sent.length = 0;
    await ctx.bundle.bot.handleUpdate(cbUpdate("sessinfo:sess-a"));
    const msg = sent.find((s) => JSON.stringify(s.args).includes("sess-a"));
    expect(msg).toBeDefined();
    expect(JSON.stringify(msg!.args)).toContain("active");
  });

  test("rename flow: sessren then next text renames instead of prompting", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/session"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("sess:sess-a"));
    sent.length = 0;
    await ctx.bundle.bot.handleUpdate(cbUpdate("sessren:sess-a"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("send the new title"))).toBe(true);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "better name"));
    expect(ctx.client.calls.some((c) => c === "rename:sess-a:better name")).toBe(true);
    expect(ctx.client.calls.some((c) => c.startsWith("prompt:"))).toBe(false);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "real prompt"));
    expect(ctx.client.calls.some((c) => c.startsWith("prompt:sess-1:real prompt"))).toBe(true);
  });
});

describe("thinking chains", () => {
  test("/reasoning on|off stores override", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/reasoning on"));
    expect(ctx.state.getOverride(111, "reasoning")).toBe("on");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/reasoning off"));
    expect(ctx.state.getOverride(111, "reasoning")).toBe("off");
  });

  test("reasoning deltas buffered and sent on idle when enabled", async () => {
    ctx.state.setPairing(111);
    ctx.state.setOverride(111, "reasoning", "on");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_a1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.delta", properties: { sessionID: "sess-1", messageID: "msg_a1", field: "reasoning", delta: "let me think about " } });
    ctx.bundle.handleEvent({ type: "message.part.delta", properties: { sessionID: "sess-1", messageID: "msg_a1", field: "reasoning", delta: "the bug" } });
    ctx.bundle.handleEvent({ type: "message.part.delta", properties: { sessionID: "sess-1", messageID: "msg_a1", field: "text", delta: "fixed it" } });
    ctx.bundle.handleEvent({ type: "session.idle", properties: { sessionID: "sess-1" } });
    await Bun.sleep(0);
    const think = sent.find((s) => JSON.stringify(s.args).includes("let me think about"));
    expect(think).toBeDefined();
    expect(JSON.stringify(think!.args)).toContain("let me think about the bug");
  });

  test("no thinking message when disabled even with buffered reasoning", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_a1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.delta", properties: { sessionID: "sess-1", messageID: "msg_a1", field: "reasoning", delta: "secret thoughts" } });
    ctx.bundle.handleEvent({ type: "session.idle", properties: { sessionID: "sess-1" } });
    expect(sent.some((s) => JSON.stringify(s.args).includes("secret thoughts"))).toBe(false);
  });
});

describe("full-answer delivery", () => {
  test("multi-message turn delivers both messages joined on idle", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_m1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_m2", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { sessionID: "sess-1", part: { type: "text", text: "first part", sessionID: "sess-1", messageID: "msg_m1", id: "p1" } } });
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { sessionID: "sess-1", part: { type: "text", text: "second part", sessionID: "sess-1", messageID: "msg_m2", id: "p2" } } });
    ctx.bundle.handleEvent({ type: "session.idle", properties: { sessionID: "sess-1" } });
    await Bun.sleep(0);
    const final = sent.find((s) => s.method === "editMessageText" && JSON.stringify(s.args).includes("first part") && JSON.stringify(s.args).includes("second part"));
    expect(final).toBeDefined();
  });

  test("answer longer than 3900 chars is split into multiple messages", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    const long = "x".repeat(4500);
    ctx.bundle.handleEvent({ type: "message.updated", properties: { info: { id: "msg_l1", role: "assistant" } } } as never);
    ctx.bundle.handleEvent({ type: "message.part.updated", properties: { sessionID: "sess-1", part: { type: "text", text: long, sessionID: "sess-1", messageID: "msg_l1", id: "p1" } } });
    ctx.bundle.handleEvent({ type: "session.idle", properties: { sessionID: "sess-1" } });
    await Bun.sleep(5);
    const fullLen = sent
      .filter((s) => s.method === "editMessageText" || s.method === "sendMessage")
      .map((s) => {
        const a = s.args as { text?: string };
        return a.text?.length ?? 0;
      })
      .reduce((acc, n) => acc + n, 0);
    expect(fullLen).toBeGreaterThanOrEqual(4500);
    const sendCount = sent.filter((s) => s.method === "sendMessage" && (s.args as { text?: string }).text?.includes("xxx")).length;
    expect(sendCount).toBeGreaterThanOrEqual(1);
  });

  test("tool part shows status line with tool name and file title, never content", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "go"));
    ctx.bundle.handleEvent({
      type: "message.part.updated",
      properties: {
        sessionID: "sess-1",
        part: { type: "tool", tool: "edit", sessionID: "sess-1", callID: "c1", state: { status: "completed", title: "src/main.ts", input: { path: "src/main.ts" }, output: "SHOULD NOT APPEAR" } },
      },
    });
    const toolLine = sent.find((s) => JSON.stringify(s.args).includes("🔧 edit: src/main.ts"));
    expect(toolLine).toBeDefined();
    expect(sent.some((s) => JSON.stringify(s.args).includes("SHOULD NOT APPEAR"))).toBe(false);
  });

  test("/project lists worktrees with compact index callbacks", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/project"));
    const kbMsg = sent.find((s) => JSON.stringify(s.args).includes("pdir:0"));
    expect(kbMsg).toBeDefined();
    expect(ctx.client.calls.some((c) => c === "listProjects")).toBe(true);
    const kb = (kbMsg!.args as { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } }).reply_markup.inline_keyboard.flat();
    for (const b of kb) expect(b.callback_data.length).toBeLessThanOrEqual(64);
  });

  test("pdir:0 opens the sessions view for the stored directory", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/project"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("pdir:0"));
    expect(ctx.state.getOverride(111, "workdir")).toBe("C:/x");
    const kbMsg = sent.find((s) => JSON.stringify(s.args).includes("Sessions in C:/x"));
    expect(kbMsg).toBeDefined();
    const kb = JSON.stringify(kbMsg!.args);
    expect(kb).toContain("old title");
    expect(kb).toContain("pnew:0");
  });

  test("pnew:0 creates a session in the chosen directory", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/project"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("pdir:0"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("pnew:0"));
    expect(ctx.client.calls.some((c) => c === "createSession:C:/x:")).toBe(true);
    expect(ctx.state.getSession(111, "C:/x")).toBe("sess-1");
    expect(ctx.state.getOverride(111, "workdir")).toBe("C:/x");
    expect(sent.some((s) => JSON.stringify(s.args).includes("new session"))).toBe(true);
  });

  test("very long worktree stays under Telegram 64-byte callback limit", async () => {
    ctx.state.setPairing(111);
    const longDir = "C:/x/" + "very-long-segment/".repeat(12) + "end";
    ctx.client.listProjects = async () => [{ id: "p1", worktree: longDir }];
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/project"));
    const kbMsg = sent.find((s) => JSON.stringify(s.args).includes("pdir:"));
    expect(kbMsg).toBeDefined();
    const kb = (kbMsg!.args as { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } }).reply_markup.inline_keyboard.flat();
    expect(kb.length).toBeGreaterThanOrEqual(1);
    for (const b of kb) expect(b.callback_data.length).toBeLessThanOrEqual(64);
  });

  test("pdir with stale index tells the user to re-run /project", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(cbUpdate("pdir:99"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("stale"))).toBe(true);
  });

  test("setMyCommands registers the slash-command menu", async () => {
    expect(registeredCommands).toBeDefined();
    const s = JSON.stringify(registeredCommands);
    expect(s).toContain("project");
    expect(s).toContain("session");
    expect(s).toContain("reasoning");
  });
});

describe("custom project dirs", () => {
  test("/project includes persisted dirs", async () => {
    ctx.state.setPairing(111);
    ctx.state.addDir("C:/custom/proj");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "/project"));
    await ctx.bundle.bot.handleUpdate(cbUpdate("pdir:0"));
    expect(ctx.state.getOverride(111, "workdir")).toBe("C:/custom/proj");
  });

  test("full path message adds project and opens session view", async () => {
    ctx.state.setPairing(111);
    const real = mkdtempSync(join(tmpdir(), "poc-dir-")).replace(/\\/g, "/");
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, real));
    expect(ctx.state.listDirs()).toContain(real);
    expect(ctx.state.getOverride(111, "workdir")).toBe(real);
    expect(sent.some((s) => JSON.stringify(s.args).includes("Sessions in"))).toBe(true);
    expect(ctx.client.calls.some((c) => c.startsWith("prompt:"))).toBe(false);
  });

  test("nonexistent path rejected", async () => {
    ctx.state.setPairing(111);
    await ctx.bundle.bot.handleUpdate(textUpdate(111, 111, "C:\\no\\such"));
    expect(sent.some((s) => JSON.stringify(s.args).includes("folder not found"))).toBe(true);
    expect(ctx.state.listDirs()).not.toContain("C:/no/such");
  });
});
