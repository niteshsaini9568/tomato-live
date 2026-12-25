// One deployable: HTTP API + dispatch worker + offline sweeper.
// Scale out by running more copies; set RUN_WORKER=false on API-only copies if you want to split.
import { buildApp } from './app.js';
import { seedAdmin } from './auth.js';
import { config } from './config.js';
import { migrate, pool, redis } from './db.js';
import { closeQueue, startDispatchWorker } from './dispatch.js';
import { sweepOffline } from './location.js';

await migrate();
await seedAdmin();
const app = await buildApp();

let stopWorker = async () => {};
let offlineTimer;
if (config.runWorker) {
  stopWorker = startDispatchWorker(app.log);
  offlineTimer = setInterval(() => sweepOffline().catch((err) => app.log.error(err)), 5000);
}

await app.listen({ port: config.port, host: '0.0.0.0' });

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    clearInterval(offlineTimer);
    await app.close();
    await stopWorker();
    await closeQueue();
    await pool.end();
    redis.disconnect();
    process.exit(0);
  });
}
