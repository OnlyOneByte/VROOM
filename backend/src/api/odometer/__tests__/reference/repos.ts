import { appContext } from '../../../../app-context';
import { OdometerRepository } from './odometer-repository';
import { TripRepository } from './trip-repository';

export const REFERENCE_COMMIT = '78dc7050b4dcfd0d351559f94a956d6fe34a9e37';

export function referenceRepos() {
  const db = appContext().asyncDb;
  return { odometer: new OdometerRepository(db), trips: new TripRepository(db) };
}
