import { appContext } from '../../../../app-context';
import { AnalyticsQueryRepository } from './query-repository';
import { AnalyticsRepository } from './repository';

export const REFERENCE_COMMIT = '6aff9833bd8c806d9a69bf904f0e516eed5d2936';

let built: { analytics: AnalyticsRepository; analyticsQuery: AnalyticsQueryRepository } | undefined;
let builtOn: unknown;

export function referenceRepos() {
  const db = appContext().asyncDb;
  if (!built || builtOn !== db) {
    built = {
      analytics: new AnalyticsRepository(db),
      analyticsQuery: new AnalyticsQueryRepository(db),
    };
    builtOn = db;
  }
  return built;
}
