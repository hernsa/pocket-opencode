import { describe, test, expect, afterAll, beforeEach, afterEach } from "bun:test";
import { OpencodeClient, opencodeAuthHeaders } from "./client";

const seen: Array<{ method: string; path: string; body: unknown }> = [];

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    let body: unknown = undefined;
    try { body = await req.json(); } catch {}
    seen.push({ method: req.method, path: url.pathname, body });
    if (url.pathname === "/api/info") return Response.json({ id: "p1", version: "2.2.1" });
    if (url.pathname === "/api/project") return Response.json([{ id: "p1", canonical: "C:/x" }]);
    if (url.pathname === "/api/session" && req.method === "GET") {
      const dir = url.searchParams.get("directory") ?? "";
      const base = [
        { id: "sess-a", title: "old title" },
        { id: "sess-b", title: "second" },
        { id: "sess-child", title: "child", parentID: "sess-a" },
        { id: "sess-arch", title: "archived", time: { archived: 42 } },
        { nope: true },
      ];
      if (dir === "C:/code/web" && !url.searchParams.has("cursor")) {
        return Response.json({ data: base, cursor: { next: "page-2" } });
      }
      if (url.searchParams.get("cursor") === "page-2") return Response.json({ data: [{ id: "sess-next" }] });
      return Response.json({ data: base });
    }
    if (url.pathname === "/api/session" && req.method === "POST") return Response.json({ data: { id: "sess-1" } });
    if (["/api/session/sess-1/agent", "/api/session/sess-1/model"].includes(url.pathname)) return new Response(null, { status: 204 });
    if (url.pathname === "/api/session/sess-a" && req.method === "PATCH") return Response.json({ id: "sess-a", title: "renamed!" });
    if (url.pathname === "/api/session/sess-1/prompt" && req.method === "POST") return new Response(null, { status: 200 });
    if (url.pathname === "/api/session/sess-1/interrupt" && req.method === "POST") return Response.json({ interrupted: true });
    if (url.pathname === "/api/session/sess-1/revert/commit" && req.method === "POST") return Response.json({ ok: true });
    if (url.pathname === "/api/session/sess-1/diff")
      return Response.json({ data: [
        { file: "src/a.ts", additions: 12, deletions: 3 },
        { file: "src/b.ts", additions: 0, deletions: 7 },
      ] });
    if (url.pathname === "/api/model")
      return Response.json({
        data: [
          { id: "nemotron-3-ultra-free", providerID: "opencode" },
          { id: "big-pickle", providerID: "opencode" },
          { id: "glm-5.3-flash", providerID: "chatbai" },
        ],
      });
    if (url.pathname === "/api/agent") return Response.json({ data: [{ id: "build", name: "build" }, { id: "plan", name: "plan" }] });
    if (url.pathname.startsWith("/api/session/sess-1/permission/")) return Response.json({ ok: true });
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => server.stop(true));

function makeClient(spawner?: (cmdline: string[]) => void) {
  return new OpencodeClient({ port: server.port!, spawner });
}

const authSeen: Array<{ auth: string | null; path: string }> = [];
const authServer = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const expected = "Basic " + btoa("opencode:unit-test-password");
    authSeen.push({ auth: req.headers.get("authorization"), path: url.pathname });
    const ok = req.headers.get("authorization") === expected;
    if (!ok) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": 'Basic realm="Secure Area"' } });
    if (url.pathname === "/api/info") return Response.json({ version: "2.2.1" });
    if (url.pathname === "/api/session" && req.method === "POST") return Response.json({ data: { id: "sess-auth" } });
    return new Response("nf", { status: 404 });
  },
});

afterAll(() => authServer.stop(true));

const savedAuth: Record<string, string | undefined> = {};

beforeEach(() => {
  savedAuth.p = process.env.OPENCODE_PASSWORD;
  delete process.env.OPENCODE_PASSWORD;
});

afterEach(() => {
  if (savedAuth.p !== undefined) process.env.OPENCODE_PASSWORD = savedAuth.p;
});

describe("opencode auth", () => {
  test("opencodeAuthHeaders empty without env", () => {
    expect(opencodeAuthHeaders()).toEqual({});
  });

  test("opencodeAuthHeaders builds Basic header from OPENCODE_PASSWORD", () => {
    process.env.OPENCODE_PASSWORD = "unit-test-password";
    const h = opencodeAuthHeaders();
    expect(h["Authorization"]).toBe("Basic " + btoa("opencode:unit-test-password"));
  });

  test("client sends Basic auth header on requests", async () => {
    process.env.OPENCODE_PASSWORD = "unit-test-password";
    const c = new OpencodeClient({ port: authServer.port! });
    expect(await c.health()).toBe(true);
    expect(await c.createSession("C:/x")).toBe("sess-auth");
    expect(authSeen.every((s) => s.auth === "Basic " + btoa("opencode:unit-test-password"))).toBe(true);
  });

  test("health returns false on 401", async () => {
    const c = new OpencodeClient({ port: authServer.port! });
    expect(await c.health()).toBe(false);
  });

  test("createSession rejects on 401 instead of returning undefined id", async () => {
    const c = new OpencodeClient({ port: authServer.port! });
    await expect(c.createSession("C:/x")).rejects.toThrow(/401|Unauthorized|unauthorized/i);
  });
});

describe("OpencodeClient", () => {
  test("health returns true when server responds", async () => {
    expect(await makeClient().health()).toBe(true);
  });

  test("health returns false on dead port", async () => {
    expect(await new OpencodeClient({ port: 1 }).health()).toBe(false);
  });

  test("ensureRunning does not spawn when healthy", async () => {
    let spawned = 0;
    await makeClient(() => { spawned++; }).ensureRunning(2000);
    expect(spawned).toBe(0);
  });

  test("ensureRunning throws after timeout on dead port", async () => {
    let spawned = 0;
    const dead = new OpencodeClient({ port: 1, spawner: () => { spawned++; }, serveBinary: ["opencode", "serve"] });
    await expect(dead.ensureRunning(300)).rejects.toThrow(/did not start/);
    expect(spawned).toBe(1);
  });

  test("createSession returns id", async () => {
    const id = await makeClient().createSession("C:/code/web", "hello");
    expect(id).toBe("sess-1");
  });

  test("sets the session model and agent before admitting a queued prompt", async () => {
    seen.length = 0;
    await makeClient().prompt("sess-1", "do the thing", {
      inputId: "msg_test", model: { providerID: "anthropic", modelID: "claude-sonnet-4" }, agent: "build",
    });
    expect(seen.map(({ path, body }) => [path, body])).toEqual([
      ["/api/session/sess-1/agent", { agent: "build" }],
      ["/api/session/sess-1/model", { model: { providerID: "anthropic", id: "claude-sonnet-4" } }],
      ["/api/session/sess-1/prompt", { id: "msg_test", text: "do the thing", delivery: "queue" }],
    ]);
  });

  test("abort and undo hit their endpoints", async () => {
    const c = makeClient();
    await c.abort("sess-1");
    await c.undo("sess-1");
    expect(seen.some((x) => x.path === "/api/session/sess-1/interrupt")).toBe(true);
    expect(seen.some((x) => x.path === "/api/session/sess-1/revert/commit")).toBe(true);
  });

  test("getDiff maps additions/deletions", async () => {
    const d = await makeClient().getDiff("sess-1");
    expect(d).toEqual([
      { file: "src/a.ts", additions: 12, deletions: 3 },
      { file: "src/b.ts", additions: 0, deletions: 7 },
    ]);
  });

  test("listModels normalizes provider record into pairs", async () => {
    const m = await makeClient().listModels();
    expect(m).toEqual([
      { providerID: "opencode", modelID: "nemotron-3-ultra-free" },
      { providerID: "opencode", modelID: "big-pickle" },
      { providerID: "chatbai", modelID: "glm-5.3-flash" },
    ]);
  });

  test("listAgents normalizes objects into names", async () => {
    expect(await makeClient().listAgents()).toEqual(["build", "plan"]);
  });

  test("replyPermission posts response to permission endpoint", async () => {
    await makeClient().replyPermission("sess-1", "perm-9", "once");
    const call = seen.find((c) => c.path === "/api/session/sess-1/permission/perm-9/reply");
    expect(call).toBeDefined();
    expect((call!.body as { decision: string }).decision).toBe("once");
  });

  test("listSessions normalizes rows and drops malformed", async () => {
    const rows = await makeClient().listSessions("C:/other");
    expect(rows).toEqual([
      { id: "sess-a", title: "old title" },
      { id: "sess-b", title: "second" },
    ]);
    expect(seen.some((c) => c.method === "GET" && c.path === "/api/session")).toBe(true);
  });

  test("renameSession patches title update", async () => {
    await makeClient().renameSession("sess-a", "renamed!");
    const call = seen.find((c) => c.path === "/api/session/sess-a" && c.method === "PATCH");
    expect(call).toBeDefined();
    expect((call!.body as { title?: string }).title).toBe("renamed!");
  });

  test("listSessions follows pagination and filters child and archived sessions", async () => {
    const rows = await makeClient().listSessions("C:/code/web");
    expect(rows.map((row) => row.id)).toEqual(["sess-a", "sess-b", "sess-next"]);
  });

  test("listProjects returns worktree list", async () => {
    const rows = await makeClient().listProjects();
    expect(rows).toEqual([{ id: "p1", worktree: "C:/x" }]);
    expect(seen.some((c) => c.method === "GET" && c.path === "/api/project")).toBe(true);
  });
});

test("ensureRunning reports rejected credentials without spawning a replacement", async () => {
  let spawned = false;
  const client = new OpencodeClient({ port: authServer.port!, spawner: () => { spawned = true; } });
  await expect(client.ensureRunning()).rejects.toThrow("rejected credentials");
  expect(spawned).toBe(false);
});
