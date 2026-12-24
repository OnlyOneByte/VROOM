import { eq, sql } from 'drizzle-orm';
import { rowLock } from '../../db/row-locks';
import { insuranceTermVehicles, vehicles } from '../../db/schema';

export function ownsCoveredCars(termId: string, userId: string) {
  const covered = sql`select ${insuranceTermVehicles.vehicleId} from ${insuranceTermVehicles} where ${eq(insuranceTermVehicles.termId, termId)}`;
  const owned = sql`select 1 from ${vehicles} where ${vehicles.id} in (${covered}) and ${eq(vehicles.userId, userId)}${rowLock('share')}`;
  return sql`(select count(*) from (${owned}) as owned) = (select count(*) from (${covered}) as covered)`;
}
