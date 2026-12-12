import { expect, test } from "bun:test";
import { ApprovalStore } from "./approvals";

const entry = { sessionId: "ses_1", permissionId: "per_1", question: "Read this file?", userId: 7, chatId: 7 };

test("approval is available only to the owner on the original Telegram message", () => {
  const store = new ApprovalStore();
  const id = store.add(entry, 1000)!;
  expect(store.get(id, 7, 7, 70, 1001)).toBeUndefined();
  store.bindMessage(id, 70);
  expect(store.get(id, 8, 8, 70, 1001)).toBeUndefined();
  expect(store.get(id, 7, 8, 70, 1001)).toBeUndefined();
  expect(store.get(id, 7, 7, 71, 1001)).toBeUndefined();
  expect(store.get(id, 7, 7, 70, 1001)).toMatchObject(entry);
  expect(store.add(entry, 1001)).toBeUndefined();
  store.clearSession("ses_1");
  expect(store.get(id, 7, 7, 70, 1001)).toBeUndefined();
});

test("expired approvals cannot be used", () => {
  const store = new ApprovalStore();
  const id = store.add(entry, 1000)!;
  store.bindMessage(id, 70);
  expect(store.get(id, 7, 7, 70, 301000)).toBeUndefined();
});
