import { appContext } from '../../../../app-context';
import { AnalyticsQueryRepository } from './query-repository';
import { AnalyticsRepository } from './repository';

export const REFERENCE_COMMIT = '635c72280c69aa7d1a16291c08ea5edc6c98b125';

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
