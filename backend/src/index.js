import * as StellarSdk from "@stellar/stellar-sdk";
import { createApp } from "./app.js";
import { resolveNetwork } from "./networkConfig.js";
import { openAndMigrate } from "./store/index.js";
import { startIndexerFromEnv } from "./indexer.js";

const PORT = Number(process.env.PORT) || 8787;

/** Bad configuration is fatal: fail fast instead of serving with a guess. */
let network;
try {
  network = resolveNetwork(process.env);
} catch (err) {
  console.error(`Kitewell backend cannot start: ${err.message}`);
  process.exit(1);
}

let store;
let migration;
try {
  ({ store, migration } = await openAndMigrate(process.env));
} catch (err) {
  console.error(`Kitewell backend cannot start: ${err.message}`);
  process.exit(1);
}

let app;
try {
  app = createApp({ store });
  if (app.locals.sponsorService) await app.locals.sponsorService.ready();
} catch (err) {
  console.error(`Kitewell backend cannot start: ${err.message}`);
  await store.close();
  process.exit(1);
}
const rpc = new StellarSdk.rpc.Server(network.sorobanRpcUrl);
const indexer = startIndexerFromEnv({ store, env: process.env, rpc, network: network.network });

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
