import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { loadConfig, loadConfigOrThrow, configToEnv, printableConfig } from "./config.js";
import { openAndMigrate } from "./store/index.js";
import { startIndexerFromEnv } from "./indexer.js";

if (process.argv.includes("--print-config")) {
  const { config, problems } = loadConfig(process.env);
  if (problems.length > 0) {
    console.error(
      `Kitewell configuration is invalid:\n${problems.map((p) => `  - ${p}`).join("\n")}`,
    );
    process.exit(1);
  }
  console.log(JSON.stringify(printableConfig(config), null, 2));
  process.exit(0);
}

/** Invalid configuration is fatal: print every problem in one message. */
let config;
try {
  config = loadConfigOrThrow(process.env);
} catch (err) {
  console.error(`Kitewell backend cannot start: ${err.message}`);
  process.exit(1);
}

const PORT = config.port;
const network = config.network;
const effectiveEnv = configToEnv(config);

let store;
let migration;
try {
  ({ store, migration } = await openAndMigrate(effectiveEnv));
} catch (err) {
  console.error(`Kitewell backend cannot start: ${err.message}`);
  process.exit(1);
}

let app;
try {
  app = createApp({ store, config });
  if (app.locals.sponsorService) await app.locals.sponsorService.ready();
} catch (err) {
  console.error(`Kitewell backend cannot start: ${err.message}`);
  await store.close();
  process.exit(1);
}
const rpc = new StellarSdk.rpc.Server(network.sorobanRpcUrl);
const indexer = startIndexerFromEnv({
  store,
  env: { ...process.env, ...effectiveEnv },
  rpc,
  network: network.network,
});

const server = app.listen(PORT, () => {
  console.log(`Kitewell backend listening on http://localhost:${PORT}`);
  console.log(`Network: ${network.network} · Horizon: ${network.horizonUrl}`);
  console.log(
    `Store: ${store.driver} · schema ${migration.to}` +
      (migration.applied.length === 0
        ? " · no migration applied"
        : ` · applied ${migration.applied.join(", ")}`),
  );
  console.log(indexer ? "Indexer: running" : "Indexer: disabled");
});

let shuttingDown = false;

async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Kitewell backend shutting down on ${signal}`);
  if (indexer) await indexer.stop();
  app.locals.closeStreams();
  app.locals.closeMultisigProposals();
  await new Promise((resolve) => server.close(resolve));
  await store.close();
  process.exit(0);
}

process.on("SIGINT", () => {
  shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  shutdown("SIGTERM");
});
