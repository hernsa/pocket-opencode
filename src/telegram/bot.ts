import { Bot, type Context, InlineKeyboard } from "grammy";
import { randomInt, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import type { AppConfig } from "../config";
import type { StateStore } from "../state";
import { escapeHtml, chunk, mdToTelegramHtml, balancePre, friendlyError } from "./format";
import type { OcEvent } from "../opencode/stream";
import type { PromptOpts } from "../opencode/client";
import { readDesktopProjects } from "../opencode/localdirs";
import { ApprovalStore, registerApprovalHandlers } from "./approvals";

export interface OcApi {
  health(): Promise<boolean>;
  createSession(directory: string, title?: string): Promise<string>;
  prompt(sessionId: string, text: string, opts?: PromptOpts): Promise<void>;
  abort(sessionId: string): Promise<void>;
  undo(sessionId: string): Promise<void>;
  getDiff(sessionId: string): Promise<Array<{ file: string; additions: number; deletions: number }>>;
  listModels(): Promise<Array<{ providerID: string; modelID: string }>>;
  listAgents(): Promise<string[]>;
  listSessions(directory: string): Promise<Array<{ id: string; title: string }>>;
  listProjects(): Promise<Array<{ id: string; worktree: string }>>;
  renameSession(sessionId: string, title: string): Promise<void>;
  replyPermission(sessionId: string, permissionId: string, response: "once" | "always" | "reject"): Promise<void>;
}

export interface BotBundle {
  bot: Bot;
  handleEvent: (e: OcEvent) => void;
  pairingCode: string;
  onDisconnect: () => void;
}

const THINK_VALUES = ["low", "medium", "high", "max"] as const;

export const BOT_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "status", description: "Show project, session, model, health" },
  { command: "new", description: "Start a fresh opencode session" },
  { command: "project", description: "Pick a project and browse its sessions" },
  { command: "session", description: "Browse sessions in current project" },
  { command: "model", description: "Switch the model" },
  { command: "agent", description: "Switch the agent" },
  { command: "think", description: "Set thinking: low/medium/high/max" },
  { command: "cd", description: "Switch project folder" },
  { command: "reasoning", description: "Show/hide thinking chains" },
  { command: "stop", description: "Abort the current run" },
  { command: "undo", description: "Revert opencode's last change" },
  { command: "diff", description: "Show changed files (+/- lines)" },
];

export function createBot(
  cfg: AppConfig,
  state: StateStore,
  client: OcApi,
  opts?: { print?: (s: string) => void; eventsReady?: () => boolean }
): BotBundle {
  const print = opts?.print ?? ((s: string) => console.log(s));
  const pairingCode = String(randomInt(100000, 1000000));
  print(pairingCode);

  const bot = new Bot(cfg.telegramToken);
  const approvals = new ApprovalStore();

  interface RenderState {
    userId: number;
    inputId: string;
    delivered: boolean;
    reasoning: Map<string, string>;
    edits: Promise<void>;
    chatId: number;
    msgId: number;
    msgIds: string[];
    texts: Map<string, string>;
    lastEdit: number;
  }

  const renderStates = new Map<string, RenderState>();
  const roles = new Map<string, string>();
  const pendingRename = new Map<number, string>();
  const toolMsg = new Map<string, number>();
  const lastDirs = new Map<number, { messageId: number; dirs: string[] }>();
  const sessionMenus = new Map<number, { messageId: number; directory: string; ids: Set<string>; next?: number }>();
  const sessionActions = new Map<number, { messageId: number; directory: string; sessionId: string }>();

  function joinTexts(rs: RenderState): string {
    return rs.msgIds.map((id) => rs.texts.get(id) ?? "").join("\n\n").trim();
  }

  async function renderThrottled(rs: RenderState): Promise<void> {
    const now = Date.now();
    if (now - rs.lastEdit < 1200) return;
    rs.lastEdit = now;
    const full = joinTexts(rs);
    if (full.length === 0) return;
    const t = full.length > 3000 ? "…" + full.slice(full.length - 3000 + 1) : full;
    rs.edits = rs.edits.then(() => bot.api.editMessageText(rs.chatId, rs.msgId, mdToTelegramHtml(t), { parse_mode: "HTML" })).then(() => {}, () => {});
    await rs.edits;
  }

  async function deliverFinal(rs: RenderState): Promise<void> {
    await rs.edits;
    const full = joinTexts(rs);
    const parts = full.length > 0 ? balancePre(chunk(full).map(mdToTelegramHtml)) : ["(empty response)"];
    await bot.api.editMessageText(rs.chatId, rs.msgId, parts[0], { parse_mode: "HTML" }).catch(() => {});
    for (let i = 1; i < parts.length; i++) {
      await bot.api.sendMessage(rs.chatId, parts[i], { parse_mode: "HTML" }).catch(() => {});
    }
  }

  function appendText(rs: RenderState, messageId: string, delta: string): void {
    const cur = rs.texts.get(messageId) ?? "";
    if (!rs.texts.has(messageId)) rs.msgIds.push(messageId);
    rs.texts.set(messageId, cur + delta);
  }

  function roleOf(messageId: unknown): string | undefined {
    return typeof messageId === "string" ? roles.get(messageId) : undefined;
  }

  function parseModel(v: string | undefined): { providerID: string; modelID: string } | undefined {
    if (!v) return undefined;
    const separator = v.indexOf("/");
    if (separator <= 0 || separator === v.length - 1) return undefined;
    return { providerID: v.slice(0, separator), modelID: v.slice(separator + 1) };
  }

  async function reply(ctx: Context, text: string): Promise<void> {
    for (const part of balancePre(chunk(text))) {
      await ctx.reply(part, { parse_mode: "HTML" });
    }
  }

  function activeProjectName(ctx: Context): string {
    const stored = ctx.from ? state.getActiveProject(ctx.from.id) : undefined;
    const name = stored ?? cfg.projects[0].name;
    return cfg.projects.some((p) => p.name === name) ? name : cfg.projects[0].name;
  }

  function projectByName(name: string) {
    return cfg.projects.find((p) => p.name === name) ?? cfg.projects[0];
  }

  function activeDirectory(ctx: Context): string {
    const uid = ctx.from!.id;
    const wd = state.getOverride(uid, "workdir");
    if (wd) return wd;
    return projectByName(activeProjectName(ctx)).path;
  }

  bot.use(async (ctx, next) => {
    const uid = ctx.from?.id;
    if (uid === undefined || !cfg.allowedUserIds.includes(uid) || ctx.chat?.type !== "private" || ctx.chat.id !== uid) return;
    await next();
  });

  bot.use(async (ctx, next) => {
    if (state.isPaired(ctx.chat!.id)) return next();
    if (ctx.callbackQuery) {
      await ctx.answerCallbackQuery("Pair this chat first.");
      return;
    }
    const text = ctx.message?.text;
    if (text?.startsWith("/pair ")) {
      if (text.slice(6).trim() === pairingCode) {
        state.setPairing(ctx.chat!.id);
        await reply(ctx, "Paired. Send me a prompt to get started.");
      } else {
        await reply(ctx, "Wrong code.");
      }
      return;
    }
    await reply(ctx, "Pairing required. Send /pair &lt;code&gt; (code printed in the terminal).");
  });

  registerApprovalHandlers(bot, approvals, client);

  bot.command("status", async (ctx) => {
    const uid = ctx.from!.id;
    const dir = activeDirectory(ctx);
    const up = await client.health().catch(() => false);
    const lines = [
      `directory: ${escapeHtml(dir)}`,
      `session: ${escapeHtml(state.getSession(uid, dir) ?? "none")}`,
      `model: ${escapeHtml(state.getOverride(uid, "model") ?? "default")}`,
      `agent: ${escapeHtml(state.getOverride(uid, "agent") ?? "default")}`,
      `thinking: ${escapeHtml(state.getOverride(uid, "thinking") ?? "not set")}`,
      `reasoning: ${escapeHtml(state.getOverride(uid, "reasoning") ?? "off")}`,
      `opencode: ${up ? "up" : "down"}`,
    ];
    await reply(ctx, lines.join("\n"));
  });

  bot.command("new", async (ctx) => {
    const uid = ctx.from!.id;
    const dir = activeDirectory(ctx);
    try {
      const id = await client.createSession(dir);
      state.setSession(uid, dir, id);
      await reply(ctx, `session ${escapeHtml(id.slice(0, 8))} created`);
    } catch (e) {
      await reply(ctx, `could not reach opencode: ${escapeHtml(friendlyError((e as Error).message))}`);
    }
  });

  bot.command("model", async (ctx) => {
    const models = await client.listModels();
    if (models.length === 0) return void reply(ctx, "no models found");
    const providers = [...new Set(models.map((m) => m.providerID))];
    const kb = new InlineKeyboard();
    for (const pid of providers) kb.text(pid, `prov:${pid}`).row();
    await ctx.reply("Pick a provider:", { reply_markup: kb });
  });

  bot.callbackQuery(/^prov:(.+)$/, async (ctx) => {
    const pid = ctx.match[1];
    const models = (await client.listModels()).filter((m) => m.providerID === pid);
    if (models.length === 0) return void reply(ctx, `no models for ${escapeHtml(pid)}`);
    const kb = new InlineKeyboard();
    for (const m of models) kb.text(`${m.providerID}/${m.modelID}`, `model:${m.providerID}/${m.modelID}`).row();
    await ctx.answerCallbackQuery();
    await ctx.reply(`Models for ${escapeHtml(pid)}:`, { reply_markup: kb });
  });

  bot.command("agent", async (ctx) => {
    const agents = await client.listAgents();
    if (agents.length === 0) return void reply(ctx, "no agents found");
    const kb = new InlineKeyboard();
    for (const a of agents.slice(0, 30)) kb.text(a, `agent:${a}`).row();
    await ctx.reply("Pick an agent:", { reply_markup: kb });
  });

  bot.command("think", async (ctx) => {
    const arg = (ctx.message?.text ?? "").split(/\s+/)[1]?.toLowerCase();
    if (!arg || !(THINK_VALUES as readonly string[]).includes(arg)) {
      return void reply(ctx, `Usage: /think &lt;${THINK_VALUES.join("|")}&gt;`);
    }
    state.setOverride(ctx.from!.id, "thinking", arg);
    await reply(ctx, `thinking stored: ${arg} (OpenCode controls the active model variant)`);
  });

  bot.command("cd", async (ctx) => {
    const kb = new InlineKeyboard();
    for (const p of cfg.projects.slice(0, 20)) kb.text(p.name, `cd:${p.name}`).row();
    await ctx.reply("Switch project:", { reply_markup: kb });
  });

  bot.command("project", async (ctx) => {
    const projects = await client.listProjects().catch(() => []);
    const desktop = readDesktopProjects();
    const dirs = [...new Map(
      [
        ...state.listDirs(),
        ...projects.map((p) => p.worktree),
        ...desktop.map((d) => d.worktree),
        ...cfg.projects.map((p) => p.path),
      ]
        .filter((d) => d && d !== "/")
        .map((d) => d.replace(/\\/g, "/"))
        .map((d) => [d.toLowerCase(), d] as const)
    ).values()];
    if (dirs.length === 0) return void reply(ctx, "no projects known - send a full folder path to add one");

    const kb = new InlineKeyboard();
    for (const [i, dir] of dirs.slice(0, 25).entries()) {
      kb.text(dir.length > 60 ? dir.slice(0, 57) + "..." : dir, `pdir:${i}`).row();
    }
    const message = await ctx.reply("Pick a project — or send a full folder path to add one:", { reply_markup: kb });
    lastDirs.set(ctx.from!.id, { messageId: message.message_id, dirs: dirs.slice(0, 25) });
  });

  const SESSION_PAGE_SIZE = 50;

  async function showProjectSessions(ctx: Context, uid: number, dir: string, offset = 0): Promise<void> {
    if (activeDirectory(ctx) !== dir) pendingRename.delete(uid);
    state.setOverride(uid, "workdir", dir);
    sessionMenus.delete(uid);
    sessionActions.delete(uid);
    const sessions = await client.listSessions(dir);
    const active = state.getSession(uid, dir);
    const page = sessions.slice(offset, offset + SESSION_PAGE_SIZE);
    const kb = new InlineKeyboard();
    for (const item of page) {
      const label = (item.title && item.title !== item.id ? item.title : item.id.slice(0, 8)).slice(0, 30);
      kb.text(`${active === item.id ? "● " : ""}${label}`, `sess:${item.id}`).row();
    }
    const next = offset + SESSION_PAGE_SIZE < sessions.length ? offset + SESSION_PAGE_SIZE : undefined;
    if (next !== undefined) kb.text(`▶ more sessions (${next}/${sessions.length})`, `sessp:${next}`).row();
    kb.text("➕ new session", "pnew:0").row();
    const range = next === undefined && offset === 0 ? "" : ` (${offset + 1}-${offset + page.length} of ${sessions.length})`;
    const label = sessions.length ? `Sessions in ${dir}${range}:` : `no sessions yet in ${dir}`;
    const message = await ctx.reply(label, { reply_markup: kb });
    sessionMenus.set(uid, { messageId: message.message_id, directory: dir, ids: new Set(page.map((item) => item.id)), next });
  }

  function currentMenu(ctx: Context) {
    const menu = sessionMenus.get(ctx.from!.id);
    if (menu?.messageId === ctx.callbackQuery?.message?.message_id && menu?.directory === activeDirectory(ctx)) return menu;
  }

  function currentAction(ctx: Context, sessionId: string) {
    const action = sessionActions.get(ctx.from!.id);
    if (action?.messageId === ctx.callbackQuery?.message?.message_id &&
        action?.directory === activeDirectory(ctx) && action?.sessionId === sessionId) return action;
  }

  bot.callbackQuery(/^pdir:(\d+)$/, async (ctx) => {
    const uid = ctx.from.id;
    const projects = lastDirs.get(uid);
    const dir = projects?.messageId === ctx.callbackQuery.message?.message_id ? projects?.dirs[Number(ctx.match[1])] : undefined;
    if (!dir) {
      await ctx.answerCallbackQuery("stale list — run /project again");
      return;
    }
    await ctx.answerCallbackQuery();
    await showProjectSessions(ctx, uid, dir);
  });

  bot.callbackQuery(/^sessp:(\d+)$/, async (ctx) => {
    const menu = currentMenu(ctx);
    if (menu?.next !== Number(ctx.match[1])) {
      await ctx.answerCallbackQuery("stale list — run /session again");
      return;
    }
    await ctx.answerCallbackQuery();
    await showProjectSessions(ctx, ctx.from.id, menu.directory, menu.next);
  });

  bot.callbackQuery("pnew:0", async (ctx) => {
    const uid = ctx.from.id;
    const dir = currentMenu(ctx)?.directory;
    if (!dir) {
      await ctx.answerCallbackQuery("stale list — run /session again");
      return;
    }
    try {
      const id = await client.createSession(dir);
      state.setOverride(uid, "workdir", dir);
      state.setSession(uid, dir, id);
      await ctx.answerCallbackQuery();
      await reply(ctx, `new session ${escapeHtml(id.slice(0, 8))} in ${escapeHtml(dir)}`);
    } catch (e) {
      await ctx.answerCallbackQuery().catch(() => {});
      await reply(ctx, `could not create session: ${escapeHtml(friendlyError((e as Error).message))}`);
    }
  });

  bot.command("stop", async (ctx) => {
    const uid = ctx.from!.id;
    const sid = state.getSession(uid, activeDirectory(ctx));
    if (!sid) return void reply(ctx, "no active session");
    await client.abort(sid);
    await reply(ctx, "aborted");
  });

  bot.command("undo", async (ctx) => {
    const uid = ctx.from!.id;
    const sid = state.getSession(uid, activeDirectory(ctx));
    if (!sid) return void reply(ctx, "no active session");
    await client.undo(sid);
    await reply(ctx, "reverted last change");
  });

  bot.command("diff", async (ctx) => {
    const uid = ctx.from!.id;
    const sid = state.getSession(uid, activeDirectory(ctx));
    if (!sid) return void reply(ctx, "no active session");
    const diff = await client.getDiff(sid);
    if (diff.length === 0) return void reply(ctx, "no changes yet");
    const lines = diff.slice(0, 25).map((d) => `+${d.additions}/-${d.deletions} ${d.file}`);
    const more = diff.length > 25 ? ` and ${diff.length - 25} more` : "";
    await reply(ctx, escapeHtml(lines.join("\n")) + more);
  });

  bot.command("files", async (ctx) => {
    await reply(ctx, "/files coming soon");
  });

  bot.command("session", async (ctx) => {
    const uid = ctx.from!.id;
    const dir = activeDirectory(ctx);
    await showProjectSessions(ctx, uid, dir);
  });

  bot.callbackQuery(/^sess:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const menu = currentMenu(ctx);
    if (!menu?.ids.has(id)) {
      await ctx.answerCallbackQuery("stale list — run /session again");
      return;
    }
    const kb = new InlineKeyboard()
      .text("use", `sessuse:${id}`)
      .text("rename", `sessren:${id}`)
      .text("info", `sessinfo:${id}`);
    await ctx.answerCallbackQuery();
    const message = await ctx.reply(`session ${id.slice(0, 8)}`, { reply_markup: kb });
    sessionActions.set(ctx.from.id, { messageId: message.message_id, directory: menu.directory, sessionId: id });
  });

  bot.callbackQuery(/^sessuse:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const action = currentAction(ctx, id);
    if (!action) {
      await ctx.answerCallbackQuery("stale session — run /session again");
      return;
    }
    state.setSession(ctx.from.id, action.directory, id);
    await ctx.answerCallbackQuery();
    await reply(ctx, `switched to session ${escapeHtml(id.slice(0, 8))}`);
  });

  bot.callbackQuery(/^sessinfo:(.+)$/, async (ctx) => {
    const id = ctx.match[1];
    const action = currentAction(ctx, id);
    if (!action) {
      await ctx.answerCallbackQuery("stale session — run /session again");
      return;
    }
    const active = state.getSession(ctx.from.id, action.directory);
    await ctx.answerCallbackQuery();
    await reply(ctx, `session ${escapeHtml(id)}\nstatus: ${active === id ? "active for this directory" : "archived"}`);
  });

  bot.callbackQuery(/^sessren:(.+)$/, async (ctx) => {
    if (!currentAction(ctx, ctx.match[1])) {
      await ctx.answerCallbackQuery("stale session — run /session again");
      return;
    }
    pendingRename.set(ctx.from.id, ctx.match[1]);
    await ctx.answerCallbackQuery();
    await reply(ctx, "send the new title");
  });

  bot.command("reasoning", async (ctx) => {
    const arg = (ctx.message?.text ?? "").split(/\s+/)[1]?.toLowerCase();
    if (arg !== "on" && arg !== "off") {
      return void reply(ctx, "Usage: /reasoning &lt;on|off&gt;");
    }
    state.setOverride(ctx.from!.id, "reasoning", arg);
    await reply(ctx, arg === "on" ? "thinking chains will be sent after each answer" : "thinking chains off");
  });

  bot.callbackQuery(/^model:(.+)$/, async (ctx) => {
    const value = ctx.match[1];
    state.setOverride(ctx.from!.id, "model", value);
    await ctx.answerCallbackQuery();
    await reply(ctx, `model set to ${escapeHtml(value)}`);
  });

  bot.callbackQuery(/^agent:(.+)$/, async (ctx) => {
    const value = ctx.match[1];
    state.setOverride(ctx.from!.id, "agent", value);
    await ctx.answerCallbackQuery();
    await reply(ctx, `agent set to ${escapeHtml(value)}`);
  });

  bot.callbackQuery(/^cd:(.+)$/, async (ctx) => {
    const value = ctx.match[1];
    if (!cfg.projects.some((p) => p.name === value)) {
      await ctx.answerCallbackQuery("Unknown project. Run /cd again.");
      return;
    }
    state.setActiveProject(ctx.from!.id, value);
    state.clearOverride(ctx.from!.id, "workdir");
    lastDirs.delete(ctx.from.id);
    sessionMenus.delete(ctx.from.id);
    sessionActions.delete(ctx.from.id);
    pendingRename.delete(ctx.from.id);
    await ctx.answerCallbackQuery();
    await reply(ctx, `switched to ${escapeHtml(value)}`);
  });

  bot.on("message:text", async (ctx) => {
    const uid = ctx.from!.id;
    const text = ctx.message.text;
    if (text.startsWith("/")) return;
    if (pendingRename.has(uid)) {
      const id = pendingRename.get(uid)!;
      pendingRename.delete(uid);
      try {
        await client.renameSession(id, text);
        await reply(ctx, `renamed to ${escapeHtml(text)}`);
      } catch (e) {
        await reply(ctx, `rename failed: ${escapeHtml(friendlyError((e as Error).message))}`);
      }
      return;
    }
    if (/^[A-Za-z]:[\\/]/.test(text)) {
      const norm = text.replace(/\\/g, "/");
      if (!statSync(norm, { throwIfNoEntry: false })?.isDirectory()) {
        await reply(ctx, `folder not found: ${escapeHtml(norm)}`);
        return;
      }
      state.addDir(norm);
      await showProjectSessions(ctx, uid, norm);
      return;
    }
    if (opts?.eventsReady?.() === false) {
      await reply(ctx, "OpenCode events are disconnected. Please try again shortly.");
      return;
    }
    const dir = activeDirectory(ctx);
    let sid = state.getSession(uid, dir);
    if (!sid) {
      try {
        sid = await client.createSession(dir);
        state.setSession(uid, dir, sid);
      } catch (e) {
        await reply(ctx, `could not reach opencode: ${escapeHtml(friendlyError((e as Error).message))}`);
        return;
      }
    }
    if (renderStates.has(sid)) {
      await reply(ctx, "This session already has a prompt in progress.");
      return;
    }
    const inputId = `msg_${randomUUID().replaceAll("-", "")}`;
    const placeholder = await ctx.reply("thinking");
    renderStates.set(sid, {
      userId: uid,
      inputId,
      delivered: false,
      reasoning: new Map(),
      edits: Promise.resolve(),
      chatId: ctx.chat!.id,
      msgId: placeholder.message_id,
      msgIds: [],
      texts: new Map(),
      lastEdit: 0,
    });
    try {
      const model = parseModel(state.getOverride(uid, "model"));
        await client.prompt(sid, text, {
        inputId,
        model,
        agent: state.getOverride(uid, "agent"),
      });
    } catch (e) {
      renderStates.delete(sid);
      toolMsg.delete(sid);
      approvals.clearSession(sid);
      await ctx.api.editMessageText(ctx.chat!.id, placeholder.message_id, friendlyError((e as Error).message)).catch(() => {});
    }
  });

  function finishTurn(sid: string, problem?: string): void {
    const rs = renderStates.get(sid);
    if (!rs) return;
    renderStates.delete(sid);
    toolMsg.delete(sid);
    approvals.clearSession(sid);
    if (problem) {
      void rs.edits.then(() => bot.api.editMessageText(rs.chatId, rs.msgId, problem)).catch(() => {});
      return;
    }
    void deliverFinal(rs).then(async () => {
      for (const part of balancePre(chunk([...rs.reasoning.values()].join("")).map(mdToTelegramHtml))) {
        if (part) await bot.api.sendMessage(rs.chatId, `🧠 thinking\n${part}`, { parse_mode: "HTML" }).catch(() => {});
      }
    });
  }

  function requestPermission(sid: string, rs: RenderState, permissionId: string, question: string): void {
    const id = approvals.add({ sessionId: sid, userId: rs.userId, chatId: rs.chatId, permissionId, question });
    if (!id) return;
    const keyboard = new InlineKeyboard().text("Allow", `appr:${id}:yes`).text("Deny", `appr:${id}:no`);
    void bot.api.sendMessage(rs.chatId, `Permission requested: ${question}`, { reply_markup: keyboard })
      .then((message) => approvals.bindMessage(id, message.message_id), () => approvals.delete(id));
  }

  function showTool(sid: string, rs: RenderState, tool: string): void {
    const line = `🔧 ${tool}`.slice(0, 200);
    const existing = toolMsg.get(sid);
    if (existing !== undefined) {
      if (existing !== -1) void bot.api.editMessageText(rs.chatId, existing, line).catch(() => {});
      return;
    }
    toolMsg.set(sid, -1);
    void bot.api.sendMessage(rs.chatId, line).then((message) => {
      if (renderStates.get(sid) === rs) toolMsg.set(sid, message.message_id);
    }, () => {
      if (renderStates.get(sid) === rs) toolMsg.delete(sid);
    });
  }

  function handleV2Event(type: string, data: Record<string, unknown>): void {
    const sid = data.sessionID;
    if (typeof sid !== "string") return;
    const rs = renderStates.get(sid);
    if (!rs) return;
    if (type === "session.inbox.delivered") {
      if (data.inboxID === rs.inputId) rs.delivered = true;
      else if (rs.delivered) finishTurn(sid, "Another OpenCode input took over this session.");
      return;
    }
    if (type === "session.inbox.cancelled" && data.inboxID === rs.inputId) {
      finishTurn(sid, "OpenCode cancelled this prompt.");
      return;
    }
    if (!rs.delivered) return;

    if (type === "session.execution.succeeded" || type === "session.idle") {
      finishTurn(sid);
    } else if (type === "session.execution.failed") {
      const err = data.error as { message?: string } | undefined;
      finishTurn(sid, friendlyError(err?.message ?? "OpenCode execution failed."));
    } else if (type === "session.execution.interrupted") {
      finishTurn(sid, "OpenCode interrupted this run.");
    } else if (type === "permission.asked" && typeof data.id === "string") {
      const action = typeof data.action === "string" ? data.action : "tool permission";
      const resources = Array.isArray(data.resources) ? data.resources.filter((item) => typeof item === "string") : [];
      requestPermission(sid, rs, data.id, [action, ...resources].join("\n").slice(0, 1000));
    } else if (type === "session.tool.input.started" && typeof data.name === "string") {
      showTool(sid, rs, data.name);
    } else if (typeof data.assistantMessageID === "string" && typeof data.ordinal === "number") {
      const id = `${data.assistantMessageID}:${data.ordinal}`;
      if (type === "session.text.delta" && typeof data.delta === "string") {
        appendText(rs, id, data.delta);
        void renderThrottled(rs);
      } else if (type === "session.text.ended" && typeof data.text === "string") {
        if (!rs.texts.has(id)) rs.msgIds.push(id);
        rs.texts.set(id, data.text);
        void renderThrottled(rs);
      } else if (state.getOverride(rs.userId, "reasoning") === "on") {
        if (type === "session.reasoning.delta" && typeof data.delta === "string") {
          rs.reasoning.set(id, (rs.reasoning.get(id) ?? "") + data.delta);
        } else if (type === "session.reasoning.ended" && typeof data.text === "string") {
          rs.reasoning.set(id, data.text);
        }
      }
    }
  }

  const handleEvent = (e: OcEvent): void => {
    if (e.data && typeof e.data === "object") return handleV2Event(e.type, e.data as Record<string, unknown>);
    const props = (e.properties ?? {}) as Record<string, unknown>;
    if (e.type === "message.updated") {
      const info = props["info"] as { id?: unknown; role?: unknown } | undefined;
      if (info && typeof info.id === "string" && typeof info.role === "string") {
        roles.set(info.id, info.role);
      }
      return;
    }
    if (e.type === "message.part.delta") {
      const sid = typeof props["sessionID"] === "string" ? props["sessionID"] : undefined;
      if (!sid) return;
      const delta = props["delta"];
      if (typeof delta !== "string" || delta.length === 0) return;
      if (roleOf(props["messageID"]) !== "assistant") return;
      if (props["field"] === "reasoning") {
        const rs = renderStates.get(sid);
        if (rs && state.getOverride(rs.userId, "reasoning") === "on" && typeof props["messageID"] === "string") {
          const id = props["messageID"];
          rs.reasoning.set(id, (rs.reasoning.get(id) ?? "") + delta);
        }
        return;
      }
      if (props["field"] !== "text") return;
      const rs = renderStates.get(sid);
      const mid = props["messageID"];
      if (!rs || typeof mid !== "string") return;
      appendText(rs, mid, delta);
      void renderThrottled(rs);
      return;
    }
    if (e.type === "message.part.updated") {
      const part = props["part"] as
        | { sessionID?: string; type?: string; text?: string; messageID?: unknown; tool?: string; state?: { status?: string; title?: string; input?: Record<string, unknown> } }
        | undefined;
      const delta = props["delta"];
      const sid = typeof props["sessionID"] === "string" ? props["sessionID"] : part?.sessionID;
      if (!sid) return;
      const rs = renderStates.get(sid);
      if (!rs) return;
      if (typeof delta === "string" && delta.length > 0) {
        const mid = typeof part?.messageID === "string" ? part.messageID : undefined;
        if (mid && part?.type === "text" && roleOf(mid) === "assistant") {
          appendText(rs, mid, delta);
          void renderThrottled(rs);
        }
        return;
      }
      if (part?.type === "text" && typeof part.text === "string" && roleOf(part.messageID) === "assistant") {
        const mid = typeof part.messageID === "string" ? part.messageID : undefined;
        if (mid) {
          if (!rs.texts.has(mid)) rs.msgIds.push(mid);
          rs.texts.set(mid, part.text);
          void renderThrottled(rs);
        }
        return;
      }
      if (part?.type === "tool") {
        const tool = part.tool ?? "tool";
        const state_ = part.state;
        const title = state_?.title ?? (state_?.input ? Object.keys(state_.input)[0] : undefined);
        showTool(sid, rs, title ? `${tool}: ${title}` : tool);
        return;
      }
      return;
    }
    if (e.type === "session.idle") {
      const sid = props["sessionID"];
      if (typeof sid !== "string") return;
      finishTurn(sid);
      return;
    }
    if (e.type === "session.error") {
      const sid = typeof props["sessionID"] === "string" ? props["sessionID"] : undefined;
      const errMsg = typeof props["message"] === "string"
        ? props["message"]
        : ((props["error"] as { data?: { message?: string } } | undefined)?.data?.message
          ?? (props["error"] as { message?: string } | undefined)?.message
          ?? "unknown error");
      if (sid) finishTurn(sid, `⚠️ ${friendlyError(errMsg)}`);
      return;
    }
    if (e.type === "permission.updated") {
      const permission = props as { id?: string; sessionID?: string; title?: string };
      if (!permission.id || !permission.sessionID) return;
      const rs = renderStates.get(permission.sessionID);
      if (rs) requestPermission(permission.sessionID, rs, permission.id, permission.title ?? "permission");
      return;
    }
  };

  bot.catch((err) => {
    console.error("[bot] handler error:", err.error);
  });

  const baseInit = bot.init.bind(bot);
  bot.init = async (): Promise<void> => {
    await baseInit();
    await bot.api.setMyCommands(BOT_COMMANDS).catch((e) => {
      console.error("[bot] setMyCommands failed:", e);
    });
  };

  return { bot, handleEvent, pairingCode, onDisconnect: () => {
    for (const sid of renderStates.keys()) {
      finishTurn(sid, "Lost the OpenCode event connection. Check the session before resending.");
    }
  } };
}
