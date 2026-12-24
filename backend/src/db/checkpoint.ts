#!/usr/bin/env bun

import { logger } from '../utils/logger';
import { checkpointWAL, forceCheckpointWAL, walCheckpoints } from './connection.js';
import { ACTIVE_DATABASE } from './dialect/active';

export function noWalCheckpoints(label: string): string {
  return `${label} has no WAL checkpoints, so there is nothing to do.`;
}

async function manualCheckpoint() {
  if (!walCheckpoints()) {
    logger.checkpoint(noWalCheckpoints(ACTIVE_DATABASE.label));
    return;
  }
  try {
    logger.checkpoint('Running manual WAL checkpoint...');

    if (process.argv.includes('--restart') || process.argv.includes('--force')) {
      logger.checkpoint('Using RESTART mode...');
      forceCheckpointWAL();
    } else {
      logger.checkpoint('Using TRUNCATE mode...');
      checkpointWAL();
    }

    logger.checkpoint('Checkpoint completed successfully');
  } catch (error) {
    logger.error('Checkpoint failed', { error });
    process.exit(1);
  }
}

if (import.meta.main) {
  await manualCheckpoint();
}
