import { resolve } from "node:path";
import { loadConfig } from "./config";
import { openState } from "./state";
import { OpencodeClient } from "./opencode/client";
import { connectBot } from "./connect-bot";

const CONFIG_PATH = process.env["POCKET_CONFIG"] ?? resolve(process.cwd(), "config.json");

async function main(): Promise<void> {
  const cfg = loadConfig(CONFIG_PATH);
  const client = new OpencodeClient({ port: cfg.opencodePort });
  await client.ensureRunning();

  const state = openState(cfg.dbPath);
  const bundle = connectBot(cfg, state, client);

  const stop = () => { void bundle.bot.stop().catch(console.error); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    await bundle.bot.start({
      onStart: () => console.log("[pocket] Telegram bot is live. Ctrl+C to stop."),
    });
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    bundle.events.unsubscribe();
    state.close();
  }
}

main().catch((e) => {
  console.error("[pocket] fatal:", e);
  process.exit(1);
});
