import { expect, test } from "bun:test";
import type { Update } from "grammy/types";
import { connectBot } from "../src/connect-bot";
import { openState } from "../src/state";
import { OpencodeClient } from "../src/opencode/client";

async function waitFor(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2500;
  while (!condition()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for an OpenCode or Telegram event");
    await Bun.sleep(10);
  }
}

test("routes final SSE replies and tool approvals to their originating Telegram chats", async () => {
  let stream: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const emit = (type: string, data: Record<string, unknown> = {}) => {
    stream.enqueue(encoder.encode(`data: ${JSON.stringify({ type, data })}\n\n`));
  };
  const inputs = new Map<string, string>();
  const approvals: unknown[] = [];
  let sessionCount = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const { pathname } = new URL(req.url);
      if (pathname === "/api/event") {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            stream = controller;
            emit("server.connected");
          },
        }), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (pathname === "/api/session" && req.method === "POST") {
        const body = await req.json();
        if (body.location?.directory !== "C:/repo") return new Response(null, { status: 400 });
        return Response.json({ data: { id: `ses_${++sessionCount}` } });
      }
      const path = /^\/api\/session\/(ses_\d+)\/prompt$/.exec(pathname);
      if (path && req.method === "POST") {
        const body = await req.json();
        if (typeof body.text !== "string" || !body.id?.startsWith("msg_") || body.delivery !== "queue") {
          return new Response(null, { status: 400 });
        }
        inputs.set(path[1], body.id);
        return Response.json({ data: { id: body.id } });
      }
      if (pathname === "/api/session/ses_2/permission/per_2/reply" && req.method === "POST") {
        approvals.push(await req.json());
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    },
  });

  const state = openState(":memory:");
  const bundle = connectBot({
    telegramToken: "123:smoke", allowedUserIds: [42, 84, 126], opencodePort: server.port!,
    dbPath: ":memory:", projects: [{ name: "repo", path: "C:/repo" }],
  }, state, new OpencodeClient({ port: server.port! }), { print: () => {} });
  const botInfo = { id: 123, is_bot: true, first_name: "Pocket", username: "pocket_test" };
  type RecordedPayload = { chat_id?: number; message_id?: number; text?: string;
    reply_markup?: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
  const sent: Array<{ method: string; payload: RecordedPayload }> = [];
  let messageId = 0;

  bundle.bot.api.config.use((async (_previous: unknown, method: string, payload: RecordedPayload) => {
    sent.push({ method, payload });
    if (method === "getMe") return { ok: true, result: botInfo };
    if (method === "sendMessage") {
      return { ok: true, result: { message_id: ++messageId, chat: { id: payload.chat_id, type: "private" }, date: 0 } };
    }
    return { ok: true, result: true };
  }) as never);

  let updateId = 0;
  const user = (id: number) => ({ id, is_bot: false, first_name: "Tester" });
  async function prompt(id: number, text: string, groupId?: number) {
    await bundle.bot.handleUpdate({
      update_id: ++updateId,
      message: { message_id: updateId, from: user(id), date: 0, text,
        chat: groupId ? { id: groupId, type: "group", title: "Group" } : { id, type: "private", first_name: "Tester" } },
    } as Update);
  }
  async function tap(id: number, message_id: number, data: string) {
    await bundle.bot.handleUpdate({
      update_id: ++updateId,
      callback_query: { id: String(updateId), from: user(id), chat_instance: "1", data,
        message: { message_id, date: 0, from: botInfo, chat: { type: "private", id, first_name: "Tester" }, text: "Permission requested" } },
    } as Update);
  }
  function answer(sessionID: string, text: string) {
    const part = { sessionID, assistantMessageID: "msg_assistant", ordinal: 0 };
    emit("session.text.delta", { ...part, delta: "partial" });
    emit("session.text.ended", { ...part, text });
    emit("session.execution.succeeded", { sessionID });
  }

  try {
    await bundle.bot.init();
    await waitFor(bundle.isConnected);
    state.setPairing(42);
    state.setPairing(84);
    state.setOverride(42, "reasoning", "on");
    await prompt(84, "group message", -99);
    expect(sessionCount).toBe(0);
    await prompt(42, "first prompt");
    await prompt(84, "second prompt");
    expect(inputs.size).toBe(2);

    emit("session.inbox.delivered", { sessionID: "ses_1", inboxID: inputs.get("ses_1") });
    // Another OpenCode input in the same session must never claim the Telegram reply.
    emit("session.inbox.delivered", { sessionID: "ses_2", inboxID: "msg_desktop" });
    answer("ses_2", "private desktop reply");
    emit("permission.asked", { sessionID: "ses_desktop", id: "per_desktop", action: "desktop permission" });

    emit("session.inbox.delivered", { sessionID: "ses_2", inboxID: inputs.get("ses_2") });
    emit("permission.asked", { sessionID: "ses_2", id: "per_2", action: "read", resources: ["notes.md"] });
    await waitFor(() => sent.some(({ payload }) => payload.text === "Permission requested: read\nnotes.md"));
    const permission = sent.find(({ payload }) => payload.text === "Permission requested: read\nnotes.md")!.payload;
    expect(permission.chat_id).toBe(84);
    const decision = permission.reply_markup!.inline_keyboard[0][0].callback_data;
    await tap(42, 3, decision);
    await tap(126, 3, decision);
    await tap(84, 99, decision);
    expect(approvals).toEqual([]);
    await tap(84, 3, decision);
    expect(approvals).toEqual([{ decision: "once" }]);

    emit("session.reasoning.ended", { sessionID: "ses_2", assistantMessageID: "msg_b", ordinal: 0, text: "second user's reasoning" });
    answer("ses_2", "Final answer for 84");
    answer("ses_1", "Final answer for 42");
    const final = () => sent
      .filter(({ method, payload }) => method === "editMessageText" && payload.text?.startsWith("Final answer"))
      .map(({ payload: { chat_id, message_id, text } }) => ({ chat_id, message_id, text }))
      .sort((a, b) => (a.chat_id ?? 0) - (b.chat_id ?? 0));
    await waitFor(() => final().length >= 2);
    expect(final()).toEqual([
      { chat_id: 42, message_id: 1, text: "Final answer for 42" },
      { chat_id: 84, message_id: 2, text: "Final answer for 84" },
    ]);
    expect(sent.some(({ payload }) => /desktop (reply|permission)|second user's reasoning/.test(payload.text ?? ""))).toBe(false);
  } finally {
    bundle.events.unsubscribe();
    await server.stop(true);
    state.close();
  }
});
