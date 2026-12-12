import type { AppConfig } from "./config";
import type { StateStore } from "./state";
import { opencodeAuthHeaders } from "./opencode/client";
import { subscribeEvents } from "./opencode/stream";
import { createBot, type OcApi } from "./telegram/bot";

export function connectBot(cfg: AppConfig, state: StateStore, client: OcApi, opts?: { print?: (s: string) => void }) {
  let connected = false;
  const bundle = createBot(cfg, state, client, { ...opts, eventsReady: () => connected });
  const events = subscribeEvents(cfg.opencodePort, (event) => {
    if (event.type === "server.connected") connected = true;
    else bundle.handleEvent(event);
  }, {
    headers: opencodeAuthHeaders(),
    onDisconnect: () => {
      connected = false;
      bundle.onDisconnect();
    },
  });
  return { ...bundle, events, isConnected: () => connected };
}
