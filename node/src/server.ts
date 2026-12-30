// Process entry point: `npm start` (or `node src/server.ts`).

import { createHelperServer, WEBSOCKET_PATH } from './app.ts';
import { ConfigError, loadConfig } from './config.ts';

let config;
try {
  config = loadConfig(process.env);
} catch (error) {
  if (error instanceof ConfigError) {
    console.error(`projx-node-helper: ${error.message}`);
    process.exit(1);
  }
  throw error;
}

const server = createHelperServer({ ...config, plannerWorker: new URL('./planner-worker.ts', import.meta.url) });
const address = await server.listen();
console.log(`projx-node-helper listening on http://${address.address}:${address.port} (WebSocket ${WEBSOCKET_PATH})`);

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (stopping) {
      return;
    }
    stopping = true;
    console.log(`projx-node-helper: ${signal} received, closing`);
    server.close().then(
      () => process.exit(0),
      (error: unknown) => {
        console.error(error);
        process.exit(1);
      },
    );
  });
}
