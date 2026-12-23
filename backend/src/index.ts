import { loadServerFeatures } from './api/admin/server-features';
import { startSessionPurge, stopSessionPurge } from './api/auth/session-purge';
import { startCommunityStatsJob, stopCommunityStatsJob } from './api/community/aggregator';
import {
  reconcileCollector,
  startCommunityCollectorJob,
  stopCommunityCollectorJob,
} from './api/community/collector';
import { startSyncWorker, stopSyncWorker } from './api/providers/sync-worker';
import { startReminderScheduler, stopReminderScheduler } from './api/reminders/scheduler';
import { appContext } from './app-context';
import { finishSetup } from './boot';
import { serverOptions } from './server-options';
import './api/sync/init';
import { prepareDemoGarage } from './api/auth/demo';
import { discoverSignInProviders, requireSignInProvider } from './api/auth/providers/registry';
import { removeStaleBackupTemp } from './api/sync/temp-folders';
import { CONFIG } from './config';
import { runMigrations } from './db/boot';
import { startWalCheckpoints } from './db/connection';
import { validateTrustedProxies } from './utils/client-ip';
import { extractErrorMessage } from './utils/error-handling';
import { logger } from './utils/logger';
import { adminEmailWarnings, parsePrivateEndpointPolicy } from './utils/outbound-url';

logger.startup(`VROOM Backend starting on ${CONFIG.server.host}:${CONFIG.server.port}`);
logger.startup(`Environment: ${CONFIG.env}`);

// Bun reports an address this machine does not own as a port conflict, not as a bad address.
try {
  const probe = Bun.serve({
    hostname: CONFIG.server.host,
    port: 0,
    fetch: () => new Response(null, { status: 204 }),
  });
  await probe.stop(true);
} catch {
  logger.error(
    `Cannot bind HOST=${CONFIG.server.host} — this machine has no interface with that address. ` +
      'Use 0.0.0.0 (every interface, what a container needs), 127.0.0.1 (loopback only), or an ' +
      'address this host actually owns.'
  );
  process.exit(1);
}

requireSignInProvider();

try {
  validateTrustedProxies();
  parsePrivateEndpointPolicy(
    CONFIG.privateProviderEndpoints.allow,
    CONFIG.privateProviderEndpoints.block
  );
} catch (error) {
  logger.error(extractErrorMessage(error));
  process.exit(1);
}

// A DB made by drizzle-kit push fails here with 'already exists'; see DatabaseMigrations.md.
try {
  await finishSetup(await runMigrations());
} catch (error) {
  logger.error('Failed to run migrations on startup', {
    error,
    message: extractErrorMessage(error),
  });
  process.exit(1);
}

for (const warning of await adminEmailWarnings(CONFIG.adminEmails)) logger.warn(warning);

await discoverSignInProviders();

await loadServerFeatures(appContext().asyncDb);

try {
  await prepareDemoGarage();
} catch (error) {
  logger.error('Failed to prepare the demo garage', { message: extractErrorMessage(error) });
}

try {
  await removeStaleBackupTemp();
} catch (error) {
  logger.error('Failed to remove leftover backup and restore temp folders', {
    message: extractErrorMessage(error),
  });
}

const stopWalCheckpoints = startWalCheckpoints(
  CONFIG.env === 'development'
    ? CONFIG.database.checkpointIntervalDev
    : CONFIG.database.checkpointIntervalProd
);

startSyncWorker();
startReminderScheduler();
startSessionPurge();

startCommunityStatsJob().catch((error) => {
  logger.error('Failed to start the community stats job', {
    message: extractErrorMessage(error),
  });
});

reconcileCollector()
  .then(() => startCommunityCollectorJob())
  .catch((error) => {
    logger.error('Failed to start the community collector job', {
      message: extractErrorMessage(error),
    });
  });

const shutdown = (signal: string) => {
  logger.shutdown(`Received ${signal}, shutting down gracefully...`);

  stopSyncWorker();
  stopReminderScheduler();
  stopSessionPurge();
  stopCommunityStatsJob();
  stopCommunityCollectorJob();

  stopWalCheckpoints?.();

  process.exit(0);
};

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Bun binds every interface when no hostname is given, so HOST must always be passed through.
export default serverOptions;
