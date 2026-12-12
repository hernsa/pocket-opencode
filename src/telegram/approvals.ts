import { randomUUID } from "node:crypto";
import type { Bot } from "grammy";
import { escapeHtml } from "./format";

interface ApprovalEntry {
  sessionId: string;
  permissionId: string;
  question: string;
  userId: number;
  chatId: number;
  messageId?: number;
}

const TTL_MS = 5 * 60 * 1000;

export class ApprovalStore {
  private entries = new Map<string, ApprovalEntry & { expiresAt: number }>();

  add(entry: ApprovalEntry, now = Date.now()): string | undefined {
    for (const [id, current] of this.entries) {
      if (current.expiresAt <= now) this.entries.delete(id);
      else if (current.sessionId === entry.sessionId && current.permissionId === entry.permissionId) return;
    }
    const id = randomUUID();
    this.entries.set(id, { ...entry, expiresAt: now + TTL_MS });
    return id;
  }

  bindMessage(id: string, messageId: number): void {
    const entry = this.entries.get(id);
    if (entry) entry.messageId = messageId;
  }

  get(id: string, userId: number, chatId: number | undefined, messageId: number | undefined, now = Date.now()): ApprovalEntry | undefined {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.expiresAt <= now) {
      this.entries.delete(id);
      return;
    }
    if (entry.userId === userId && entry.chatId === chatId && messageId !== undefined && entry.messageId === messageId) return entry;
  }

  delete(id: string): void {
    this.entries.delete(id);
  }

  clearSession(sessionId: string): void {
    for (const [id, entry] of this.entries) {
      if (entry.sessionId === sessionId) this.entries.delete(id);
    }
  }
}

type PermClient = {
  replyPermission(sessionId: string, permissionId: string, response: "once" | "always" | "reject"): Promise<void>;
};

export function registerApprovalHandlers(bot: Bot, store: ApprovalStore, client: PermClient): void {
  bot.callbackQuery(/^appr:(.+):(yes|no)$/, async (ctx) => {
    const id = ctx.match[1];
    const approved = ctx.match[2] === "yes";
    const entry = store.get(id, ctx.from.id, ctx.chat?.id, ctx.callbackQuery.message?.message_id);
    if (!entry) {
      await ctx.answerCallbackQuery("This approval is unavailable or expired.");
      return;
    }
    await ctx.answerCallbackQuery();
    try {
      await client.replyPermission(entry.sessionId, entry.permissionId, approved ? "once" : "reject");
      store.delete(id);
    } catch {
      await ctx.reply("Could not send the approval. Please try again.");
      return;
    }
    await ctx.editMessageText(escapeHtml(`${approved ? "✅ allowed" : "❌ denied"}: ${entry.question}`), {
      parse_mode: "HTML",
    }).catch(() => {});
  });
}
