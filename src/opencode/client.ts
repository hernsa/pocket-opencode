import { join } from "node:path";

export const OPENCODE_VERSION = "2.2.1";

export interface PromptOpts {
  inputId?: string;
  model?: { providerID: string; modelID: string; variant?: string };
  agent?: string;
}

export interface OcClientOpts {
  port: number;
  spawner?: (cmdline: string[]) => void;
  auth?: { username: string; password: string };
  serveBinary?: string[];
}

export function opencodeAuthHeaders(
  env: Record<string, string | undefined> = process.env
): Record<string, string> {
  const password = env["OPENCODE_PASSWORD"];
  return password ? { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}` } : {};
}

type Session = { id: string; title?: string; parentID?: string; time?: { archived?: number } };
type Envelope<T> = { data: T };

export class OpencodeClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;

  constructor(private readonly opts: OcClientOpts) {
    this.baseUrl = `http://127.0.0.1:${opts.port}`;
    this.headers = opencodeAuthHeaders(opts.auth ? { OPENCODE_PASSWORD: opts.auth.password } : process.env);
  }

  private request(path: string, method = "GET", body?: unknown): Promise<Response> {
    return fetch(`${this.baseUrl}${path}`, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(path === "/api/info" ? 3000 : 15000),
      headers: {
        ...this.headers,
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async checked(path: string, operation: string, method?: string, body?: unknown): Promise<Response> {
    const response = await this.request(path, method, body);
    if (!response.ok) throw new Error(`${operation}: HTTP ${response.status}`);
    return response;
  }

  private async healthState(): Promise<"ok" | "down"> {
    const response = await this.request("/api/info").catch(() => undefined);
    if (!response) return "down";
    if (response.status === 401 || response.status === 403) {
      throw new Error(`OpenCode on port ${this.opts.port} rejected credentials. Check OPENCODE_PASSWORD.`);
    }
    if (!response.ok) throw new Error(`OpenCode health check returned HTTP ${response.status} on port ${this.opts.port}.`);
    const info = await response.json() as { version?: string; data?: { version?: string } };
    const version = info.version ?? info.data?.version;
    if (version !== OPENCODE_VERSION) {
      throw new Error(`Expected OpenCode ${OPENCODE_VERSION} on port ${this.opts.port}; found ${version ?? "an unknown server"}.`);
    }
    return "ok";
  }

  async health(): Promise<boolean> {
    return this.healthState().then((status) => status === "ok", () => false);
  }

  async ensureRunning(timeoutMs = 120000): Promise<void> {
    if (await this.healthState() === "ok") return;
    const executable = process.env["POCKET_OPENCODE_BINARY"] ?? Bun.which("opencode") ??
      (process.env["APPDATA"] && join(process.env["APPDATA"], "ai.opencode.desktop", "cli", `${OPENCODE_VERSION}-x64`, "opencode-cli.exe"));
    const command = this.opts.serveBinary ?? (executable && [executable, "serve"]);
    if (!command) throw new Error(`OpenCode ${OPENCODE_VERSION} is required. Set POCKET_OPENCODE_BINARY or add it to PATH.`);
    const args = [...command, "--port", String(this.opts.port), "--hostname", "127.0.0.1", "--log-level", "WARN"];
    if (this.opts.spawner) this.opts.spawner(args);
    else Bun.spawn(args, { stdin: "ignore", stdout: "ignore", stderr: "inherit" });
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await Bun.sleep(Math.min(500, Math.max(0, deadline - Date.now())));
      if (await this.healthState() === "ok") return;
    }
    throw new Error(`OpenCode did not start on port ${this.opts.port} within ${timeoutMs}ms.`);
  }

  async createSession(directory: string, title?: string): Promise<string> {
    const response = await this.checked("/api/session", "create session", "POST", { location: { directory }, title });
    const { data } = await response.json() as Envelope<Session>;
    if (typeof data?.id !== "string" || !data.id) throw new Error("OpenCode returned no session ID.");
    return data.id;
  }

  async prompt(sessionId: string, text: string, opts?: PromptOpts): Promise<void> {
    const session = `/api/session/${encodeURIComponent(sessionId)}`;
    if (opts?.agent) await this.checked(`${session}/agent`, "switch agent", "POST", { agent: opts.agent });
    if (opts?.model) {
      const { providerID, modelID, variant } = opts.model;
      await this.checked(`${session}/model`, "switch model", "POST", { model: { providerID, id: modelID, variant } });
    }
    const response = await this.checked(`${session}/prompt`, "prompt", "POST", {
      id: opts?.inputId, text, delivery: "queue",
    });
    await response.body?.cancel();
  }

  async abort(sessionId: string): Promise<void> {
    const response = await this.checked(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, "abort", "POST");
    const { interrupted } = await response.json() as { interrupted: boolean };
    if (!interrupted) throw new Error("OpenCode has no active run to stop.");
  }

  async undo(sessionId: string): Promise<void> {
    await this.checked(`/api/session/${encodeURIComponent(sessionId)}/revert/commit`, "commit staged revert", "POST");
  }

  async getDiff(sessionId: string): Promise<Array<{ file: string; additions: number; deletions: number }>> {
    const response = await this.checked(`/api/session/${encodeURIComponent(sessionId)}/diff`, "diff");
    const { data } = await response.json() as Envelope<Array<{ file: string; additions?: number; deletions?: number }>>;
    return data.map(({ file, additions = 0, deletions = 0 }) => ({ file, additions, deletions }));
  }

  async listModels(): Promise<Array<{ providerID: string; modelID: string }>> {
    const response = await this.checked("/api/model", "list models");
    const { data } = await response.json() as Envelope<Array<{ id: string; providerID: string }>>;
    return data.map(({ id, providerID }) => ({ providerID, modelID: id }));
  }

  async listAgents(): Promise<string[]> {
    const response = await this.checked("/api/agent", "list agents");
    const { data } = await response.json() as Envelope<Array<{ id: string }>>;
    return data.map(({ id }) => id);
  }

  async listSessions(directory: string): Promise<Array<{ id: string; title: string }>> {
    const query = new URLSearchParams({ directory, archived: "false" });
    const sessions: Array<{ id: string; title: string }> = [];
    do {
      const response = await this.checked(`/api/session?${query}`, "list sessions");
      const { data, cursor } = await response.json() as Envelope<Session[]> & { cursor?: { next?: string } };
      for (const row of data) {
        if (row.id && !row.parentID && row.time?.archived == null) sessions.push({ id: row.id, title: row.title ?? row.id });
      }
      if (!cursor?.next || cursor.next === query.get("cursor")) break;
      query.set("cursor", cursor.next);
    } while (true);
    return sessions;
  }

  async listProjects(): Promise<Array<{ id: string; worktree: string }>> {
    const response = await this.checked("/api/project", "list projects");
    const rows = await response.json() as Array<{ id: string; canonical: string }>;
    return rows.map(({ id, canonical }) => ({ id, worktree: canonical }));
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    await this.checked(`/api/session/${encodeURIComponent(sessionId)}`, "rename", "PATCH", { title });
  }

  async replyPermission(sessionId: string, permissionId: string, decision: "once" | "always" | "reject"): Promise<void> {
    const path = `/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(permissionId)}/reply`;
    await this.checked(path, "reply to permission", "POST", { decision });
  }
}
