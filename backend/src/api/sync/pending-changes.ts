import { repos } from '../../app-context';
import { logger } from '../../utils/logger';

export async function hasChangesSinceLastSync(userId: string): Promise<boolean> {
  try {
    return await repos().syncState.hasChangesSinceLastSync(userId);
  } catch (error) {
    logger.error('Failed to check changes', { userId, error });
    return true;
  }
}
