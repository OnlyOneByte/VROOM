import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
  applyMigration,
  applyMigrationsUpTo,
  countRows,
  loadMigrations,
} from './migration-helpers';

const migrations = loadMigrations();

function seeded(): Database {
  const db = new Database(':memory:');
  db.run('PRAGMA foreign_keys = ON');
  applyMigration(db, migrations[0]);
  db.run("INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@test.invalid', 'User A')");
  db.run(
    "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)"
  );
  return db;
}

describe('offline-sync idempotency: expenses_user_client_idx', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
  });
  afterEach(() => db.close());

  function insertExpense(id: string, userId: string, clientId: string | null): void {
    db.run(
      'INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, client_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, 'v1', userId, 'fuel', 1700000000, 4550, clientId]
    );
  }

  test('a client_id cannot be replayed by the same user', () => {
    insertExpense('e1', 'u1', 'client-abc');
    expect(() => insertExpense('e2', 'u1', 'client-abc')).toThrow(/UNIQUE constraint failed/);
  });

  test('the same client_id from a DIFFERENT user is accepted (tenant-scoped)', () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
    insertExpense('e1', 'u1', 'client-abc');
    insertExpense('e2', 'u2', 'client-abc');
    expect(countRows(db, 'expenses')).toBe(2);
  });

  test('server-created expenses carry NULL client_id and never collide', () => {
    for (const id of ['e1', 'e2', 'e3']) insertExpense(id, 'u1', null);
    expect(countRows(db, 'expenses')).toBe(3);
  });
});

describe('insurance claims', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
    db.run("INSERT INTO insurance_policies (id, user_id, company) VALUES ('ip1', 'u1', 'Geico')");
  });
  afterEach(() => db.close());

  test('a new claim defaults to status "filed"', () => {
    db.run(
      "INSERT INTO insurance_claims (id, policy_id, claim_date, claim_type) VALUES ('c1', 'ip1', 1700000000, 'collision')"
    );
    const row = db
      .query<{ status: string }, []>("SELECT status FROM insurance_claims WHERE id = 'c1'")
      .get();
    expect(row?.status).toBe('filed');
  });

  test('deleting a policy cascades to its claims', () => {
    db.run(
      "INSERT INTO insurance_claims (id, policy_id, claim_date, claim_type) VALUES ('c1', 'ip1', 1700000000, 'collision')"
    );
    db.run("DELETE FROM insurance_policies WHERE id = 'ip1'");
    expect(countRows(db, 'insurance_claims')).toBe(0);
  });

  test('deleting a claimed-against term SETS NULL rather than deleting the claim', () => {
    db.run(
      "INSERT INTO insurance_terms (id, policy_id, start_date, end_date) VALUES ('it1', 'ip1', 1700000000, 1730000000)"
    );
    db.run(
      "INSERT INTO insurance_claims (id, policy_id, term_id, claim_date, claim_type) VALUES ('c1', 'ip1', 'it1', 1700000000, 'collision')"
    );
    db.run("DELETE FROM insurance_terms WHERE id = 'it1'");
    const row = db
      .query<{ term_id: string | null }, []>("SELECT term_id FROM insurance_claims WHERE id = 'c1'")
      .get();
    expect(countRows(db, 'insurance_claims')).toBe(1);
    expect(row?.term_id).toBeNull();
  });
});

describe('mileage-triggered reminders', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
  });
  afterEach(() => db.close());

  test('a mileage-only reminder persists with a NULL next_due_date', () => {
    db.run(
      `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode,
         interval_mileage, last_service_odometer, next_due_odometer, start_date, next_due_date, is_active)
       VALUES ('r1', 'u1', 'Oil change', 'maintenance', 'automatic', 'mileage', 'mileage',
         5000, 30000, 35000, 1700000000, NULL, 1)`
    );
    const row = db
      .query<{ next_due_date: number | null; next_due_odometer: number }, []>(
        "SELECT next_due_date, next_due_odometer FROM reminders WHERE id = 'r1'"
      )
      .get();
    expect(row?.next_due_date).toBeNull();
    expect(row?.next_due_odometer).toBe(35000);
  });

  test('rn_reminder_user_odo_idx dedups on (reminder, recipient, due_odometer)', () => {
    db.run(
      `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode, start_date, next_due_date, is_active)
       VALUES ('r1', 'u1', 'Oil change', 'maintenance', 'automatic', 'mileage', 'mileage', 1700000000, NULL, 1)`
    );
    db.run(
      "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, due_odometer, is_read) VALUES ('n1', 'r1', 'u1', NULL, 35000, 0)"
    );
    expect(() =>
      db.run(
        "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, due_odometer, is_read) VALUES ('n2', 'r1', 'u1', NULL, 35000, 0)"
      )
    ).toThrow(/UNIQUE constraint failed/);
  });

  test('the odometer index leaves the time axis free (NULL due_odometer never collides)', () => {
    db.run(
      `INSERT INTO reminders (id, user_id, name, type, action_mode, frequency, trigger_mode, start_date, next_due_date, is_active)
       VALUES ('r1', 'u1', 'Registration', 'maintenance', 'automatic', 'yearly', 'time', 1700000000, 1730000000, 1)`
    );
    db.run(
      "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read) VALUES ('n1', 'r1', 'u1', 1730000000, 0)"
    );
    db.run(
      "INSERT INTO reminder_notifications (id, reminder_id, user_id, due_date, is_read) VALUES ('n2', 'r1', 'u1', 1760000000, 0)"
    );
    expect(countRows(db, 'reminder_notifications')).toBe(2);
  });
});

describe('user preference defaults', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
  });
  afterEach(() => db.close());

  test('an insert omitting both scalar preferences takes their defaults', () => {
    db.run("INSERT INTO user_preferences (user_id) VALUES ('u1')");
    const row = db
      .query<{ theme_preference: string; business_mileage_rate: number }, []>(
        "SELECT theme_preference, business_mileage_rate FROM user_preferences WHERE user_id = 'u1'"
      )
      .get();
    expect(row?.theme_preference).toBe('default');
    expect(row?.business_mileage_rate).toBe(0);
  });

  test('business_mileage_rate keeps fractional precision (a real, not cents)', () => {
    db.run("INSERT INTO user_preferences (user_id, business_mileage_rate) VALUES ('u1', 0.655)");
    const row = db
      .query<{ business_mileage_rate: number }, []>(
        "SELECT business_mileage_rate FROM user_preferences WHERE user_id = 'u1'"
      )
      .get();
    expect(row?.business_mileage_rate).toBeCloseTo(0.655, 10);
  });
});

describe('trips', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
  });
  afterEach(() => db.close());

  function insertTrip(id = 't1'): void {
    db.run(
      `INSERT INTO trips (id, vehicle_id, user_id, start_odometer, end_odometer, purpose, trip_date)
       VALUES (?, 'v1', 'u1', 30000, 30120, 'business', 1700000000)`,
      [id]
    );
  }

  test('the odometer/purpose/date core is NOT NULL; locations and note are optional', () => {
    insertTrip();
    const row = db
      .query<{ start_location: string | null; note: string | null }, []>(
        "SELECT start_location, note FROM trips WHERE id = 't1'"
      )
      .get();
    expect(row?.start_location).toBeNull();
    expect(row?.note).toBeNull();
    expect(() =>
      db.run(
        `INSERT INTO trips (id, vehicle_id, user_id, start_odometer, purpose, trip_date)
         VALUES ('t2', 'v1', 'u1', 30000, 'business', 1700000000)`
      )
    ).toThrow(/NOT NULL constraint failed/);
  });

  test('deleting the owning vehicle cascades to its trips', () => {
    insertTrip();
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(countRows(db, 'trips')).toBe(0);
  });

  test('deleting the owning user cascades to its trips', () => {
    insertTrip();
    db.run("DELETE FROM users WHERE id = 'u1'");
    expect(countRows(db, 'trips')).toBe(0);
  });
});

describe('vehicle sharing: vehicle_shares_active_idx', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
  });
  afterEach(() => db.close());

  function share(id: string, status: string, sharedWith = 'u2'): void {
    db.run(
      'INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status) VALUES (?, ?, ?, ?, ?, ?)',
      [id, 'v1', 'u1', sharedWith, 'editor', status]
    );
  }

  test('a second LIVE invite for the same (vehicle, invitee) is rejected', () => {
    share('s1', 'pending');
    expect(() => share('s2', 'accepted')).toThrow(/UNIQUE constraint failed/);
  });

  test('a declined or revoked share does NOT block re-inviting the same user', () => {
    share('s1', 'declined');
    share('s2', 'revoked');
    share('s3', 'pending');
    expect(countRows(db, 'vehicle_shares')).toBe(3);
  });

  test('deleting the vehicle cascades to its shares', () => {
    share('s1', 'accepted');
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(countRows(db, 'vehicle_shares')).toBe(0);
  });

  test('deleting the invitee cascades their shares but leaves the owner vehicle', () => {
    share('s1', 'accepted');
    db.run("DELETE FROM users WHERE id = 'u2'");
    expect(countRows(db, 'vehicle_shares')).toBe(0);
    expect(countRows(db, 'vehicles')).toBe(1);
  });
});

describe('sharing notifications', () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, migrations.length - 1);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@test.invalid', 'User A')");
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
    db.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)"
    );
    db.run(
      "INSERT INTO share_notifications (id, user_id, vehicle_id, kind, vehicle_name, person_id, created_at) VALUES ('n1', 'u1', 'v1', 'accepted', 'Camry', 'u2', 1)"
    );
  });
  afterEach(() => db.close());

  test('deleting the other person clears person_id and keeps the notification', () => {
    db.run("DELETE FROM users WHERE id = 'u2'");
    expect(db.query('SELECT id, person_id AS p FROM share_notifications').all()).toEqual([
      { id: 'n1', p: null },
    ]);
  });

  test('deleting the vehicle removes the notification', () => {
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(countRows(db, 'share_notifications')).toBe(0);
  });
});

describe('vehicle sharing: vehicle_shares_pending_invite_idx', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
    for (const migration of migrations.slice(1)) applyMigration(db, migration);
  });
  afterEach(() => db.close());

  function invite(id: string, status = 'pending', sharedWith: string | null = null): void {
    db.run(
      'INSERT INTO vehicle_shares (id, vehicle_id, owner_id, shared_with_id, level, status, invited_email) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, 'v1', 'u1', sharedWith, 'viewer', status, 'later@test.invalid']
    );
  }

  test('a second pending invite with no account behind it for the same (vehicle, email) is rejected', () => {
    invite('s1');
    expect(() => invite('s2')).toThrow(/UNIQUE constraint failed/);
  });

  test('a revoked unattached invite does not block inviting that email again', () => {
    invite('s1', 'revoked');
    invite('s2');
    expect(countRows(db, 'vehicle_shares')).toBe(2);
  });

  test('attached shares are left to vehicle_shares_active_idx', () => {
    db.run(
      "INSERT INTO users (id, email, display_name) VALUES ('u2', 'later@test.invalid', 'Later')"
    );
    invite('s1', 'accepted', 'u2');
    invite('s2');
    expect(countRows(db, 'vehicle_shares')).toBe(2);
  });
});

describe('expense provenance: created_by', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
  });
  afterEach(() => db.close());

  function insertExpense(id: string, createdBy: string | null): void {
    db.run(
      'INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, 'v1', 'u1', 'fuel', 1700000000, 4550, createdBy]
    );
  }

  test('created_by is nullable for self-created rows', () => {
    insertExpense('e1', null);
    expect(countRows(db, 'expenses')).toBe(1);
  });

  test('created_by may name a different user than the owner (editor on a shared vehicle)', () => {
    insertExpense('e1', 'u2');
    const row = db
      .query<{ user_id: string; created_by: string | null }, []>(
        "SELECT user_id, created_by FROM expenses WHERE id = 'e1'"
      )
      .get();
    expect(row?.user_id).toBe('u1');
    expect(row?.created_by).toBe('u2');
  });

  test('deleting the AUTHOR nulls the provenance and keeps the owner cost row', () => {
    insertExpense('e1', 'u2');
    db.run("DELETE FROM users WHERE id = 'u2'");
    const row = db
      .query<{ user_id: string; created_by: string | null }, []>(
        "SELECT user_id, created_by FROM expenses WHERE id = 'e1'"
      )
      .get();
    expect(countRows(db, 'expenses')).toBe(1);
    expect(row?.user_id).toBe('u1');
    expect(row?.created_by).toBeNull();
  });

  test('expenses.location is optional free text', () => {
    db.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount) VALUES ('e1', 'v1', 'u1', 'fuel', 1700000000, 4550)"
    );
    db.run(
      "INSERT INTO expenses (id, vehicle_id, user_id, category, date, expense_amount, location) VALUES ('e2', 'v1', 'u1', 'fuel', 1700000000, 4550, 'Shell on 5th')"
    );
    const rows = db
      .query<{ location: string | null }, []>('SELECT location FROM expenses ORDER BY id')
      .all();
    expect(rows.map((r) => r.location)).toEqual([null, 'Shell on 5th']);
  });
});

describe('push subscriptions', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
  });
  afterEach(() => db.close());

  function subscribe(id: string, userId: string, endpoint: string): void {
    db.run(
      'INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?, ?)',
      [id, userId, endpoint, 'key', 'auth']
    );
  }

  test('failure_count defaults to 0', () => {
    subscribe('s1', 'u1', 'https://push.example/1');
    const row = db
      .query<{ failure_count: number }, []>(
        "SELECT failure_count FROM push_subscriptions WHERE id = 's1'"
      )
      .get();
    expect(row?.failure_count).toBe(0);
  });

  test('the same (user, endpoint) cannot be stored twice', () => {
    subscribe('s1', 'u1', 'https://push.example/1');
    expect(() => subscribe('s2', 'u1', 'https://push.example/1')).toThrow(
      /UNIQUE constraint failed/
    );
  });

  test('a second device for the same user is allowed', () => {
    subscribe('s1', 'u1', 'https://push.example/1');
    subscribe('s2', 'u1', 'https://push.example/2');
    expect(countRows(db, 'push_subscriptions')).toBe(2);
  });

  test('the unique key is tenant-scoped — two users may carry the same endpoint', () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
    subscribe('s1', 'u1', 'https://push.example/1');
    subscribe('s2', 'u2', 'https://push.example/1');
    expect(countRows(db, 'push_subscriptions')).toBe(2);
  });

  test('deleting the user cascades to their subscriptions', () => {
    subscribe('s1', 'u1', 'https://push.example/1');
    db.run("DELETE FROM users WHERE id = 'u1'");
    expect(countRows(db, 'push_subscriptions')).toBe(0);
  });

  test('an unknown user_id is rejected by the foreign key', () => {
    expect(() => subscribe('s1', 'nobody', 'https://push.example/1')).toThrow(
      /FOREIGN KEY constraint failed/
    );
  });
});

describe('accounts: users_email_lower_idx', () => {
  let db: Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    for (const migration of migrations) applyMigration(db, migration);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@test.invalid', 'User A')");
  });
  afterEach(() => db.close());

  test('a second account whose email differs only by case is rejected', () => {
    expect(() =>
      db.run(
        "INSERT INTO users (id, email, display_name) VALUES ('u2', 'A@Test.invalid', 'User B')"
      )
    ).toThrow(/UNIQUE constraint failed/);
  });

  test('a different email is accepted', () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
    expect(countRows(db, 'users')).toBe(2);
  });
});

describe('provider health defaults', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
    for (const migration of migrations.slice(1)) applyMigration(db, migration);
  });
  afterEach(() => db.close());

  test('a new provider starts active, with no error, no check yet and no failures', () => {
    db.run(
      "INSERT INTO user_providers (id, user_id, domain, provider_type, display_name, credentials) VALUES ('p1', 'u1', 'storage', 's3', 'S3', '')"
    );
    expect(
      db
        .query(
          "SELECT status, last_error_code, last_checked_at, failure_count FROM user_providers WHERE id = 'p1'"
        )
        .get()
    ).toEqual({ status: 'active', last_error_code: null, last_checked_at: null, failure_count: 0 });
  });
});

describe('roles and overrides', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
    for (const migration of migrations.slice(1)) applyMigration(db, migration);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
    db.run(
      "INSERT INTO role_assignments (id, user_id, role_id, scope_id, granted_by) VALUES ('ra1', 'u2', 'builtin_editor', 'v1', 'u1')"
    );
    db.run(
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect, set_by) VALUES ('po1', 'u2', 'vehicle', 'v1', 'vehicle.trip.read', 'deny', 'u1')"
    );
  });
  afterEach(() => db.close());

  const assignmentsOf = (userId: string) =>
    db.query('SELECT id FROM role_assignments WHERE user_id = ?').all(userId).length;

  test('deleting the vehicle drops its assignments and overrides', () => {
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(assignmentsOf('u2')).toBe(0);
    expect(countRows(db, 'permission_overrides')).toBe(0);
  });

  test('deleting the member drops their assignments and overrides', () => {
    db.run("DELETE FROM users WHERE id = 'u2'");
    expect(assignmentsOf('u2')).toBe(0);
    expect(countRows(db, 'permission_overrides')).toBe(0);
  });

  test('deleting the person who granted them keeps the grant', () => {
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u3', 'c@test.invalid', 'User C')");
    db.run("UPDATE role_assignments SET granted_by = 'u3' WHERE id = 'ra1'");
    db.run("DELETE FROM users WHERE id = 'u3'");
    expect(db.query("SELECT granted_by FROM role_assignments WHERE id = 'ra1'").get()).toEqual({
      granted_by: null,
    });
  });

  test('a server role or server override is held once per person, despite the NULL scope id', () => {
    expect(() =>
      db.run(
        "INSERT INTO role_assignments (id, user_id, role_id, scope_id) VALUES ('ra2', 'u1', 'builtin_member', NULL)"
      )
    ).toThrow(/UNIQUE constraint failed/);
    const override =
      "INSERT INTO permission_overrides (id, user_id, scope, scope_id, permission, effect) VALUES (?, 'u1', 'server', NULL, 'account.delete', 'deny')";
    db.run(override, ['po2']);
    expect(() => db.run(override, ['po3'])).toThrow(/UNIQUE constraint failed/);
  });

  test('deleting a role drops its permissions and assignments', () => {
    db.run("DELETE FROM roles WHERE id = 'builtin_editor'");
    expect(assignmentsOf('u2')).toBe(0);
    expect(assignmentsOf('u1')).toBe(1);
  });
});

describe('sign-up settings and server invites', () => {
  let db: Database;
  beforeEach(() => {
    db = seeded();
    for (const migration of migrations.slice(1)) applyMigration(db, migration);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
    db.run('DELETE FROM server_settings');
  });
  afterEach(() => db.close());

  test('a new settings row defaults to invite only with no domain list', () => {
    db.run('INSERT INTO server_settings (id) VALUES (1)');
    expect(
      db.query('SELECT signup_mode, allowed_email_domains FROM server_settings').get()
    ).toEqual({ signup_mode: 'invite', allowed_email_domains: '' });
  });

  test('deleting the people on an invite or a settings change keeps the row', () => {
    db.run(
      "INSERT INTO server_invites (id, email, created_by, expires_at, used_by) VALUES ('i1', 'x@test.invalid', 'u1', 1, 'u2')"
    );
    db.run("INSERT INTO server_settings (id, updated_by) VALUES (1, 'u1')");
    db.run("DELETE FROM users WHERE id IN ('u1', 'u2')");
    expect(
      db.query("SELECT created_by, used_by FROM server_invites WHERE id = 'i1'").get()
    ).toEqual({ created_by: null, used_by: null });
    expect(db.query('SELECT updated_by FROM server_settings').get()).toEqual({ updated_by: null });
  });
});

describe('structured insurance', () => {
  let db: Database;
  const coverage = (id: string, code: string, vehicle = 'NULL') =>
    db.run(
      `INSERT INTO insurance_coverages (id, term_id, vehicle_id, code) VALUES ('${id}', 'it1', ${vehicle}, '${code}')`
    );
  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, migrations.length - 1);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@test.invalid', 'User A')");
    db.run(
      "INSERT INTO vehicles (id, user_id, make, model, year) VALUES ('v1', 'u1', 'Toyota', 'Camry', 2022)"
    );
    db.run("INSERT INTO insurance_policies (id, user_id, company) VALUES ('ip1', 'u1', 'Geico')");
    db.run(
      "INSERT INTO insurance_terms (id, policy_id, start_date, end_date) VALUES ('it1', 'ip1', 1700000000, 1730000000)"
    );
  });
  afterEach(() => db.close());

  test('a new policy has the renewal reminder off, and a new term is active with no refund', () => {
    expect(db.query('SELECT renewal_reminder FROM insurance_policies').get()).toEqual({
      renewal_reminder: 0,
    });
    expect(db.query('SELECT status, refund_total FROM insurance_terms').get()).toEqual({
      status: 'active',
      refund_total: 0,
    });
  });

  test('icov_term_code_idx and icov_term_vehicle_code_idx allow each kind once, and other any number of times', () => {
    coverage('c1', 'collision');
    coverage('c2', 'collision', "'v1'");
    coverage('c3', 'other');
    coverage('c4', 'other');
    coverage('c5', 'other', "'v1'");
    coverage('c6', 'other', "'v1'");
    expect(() => coverage('c7', 'collision')).toThrow(/UNIQUE constraint failed/);
    expect(() => coverage('c8', 'collision', "'v1'")).toThrow(/UNIQUE constraint failed/);
  });

  test('deleting a term, car or policy cascades to its coverages, discounts and drivers', () => {
    coverage('c1', 'rental', "'v1'");
    coverage('c2', 'collision');
    db.run(
      "INSERT INTO insurance_term_discounts (id, term_id, label) VALUES ('d1', 'it1', 'Multi')"
    );
    db.run(
      "INSERT INTO insurance_policy_drivers (id, policy_id, name) VALUES ('n1', 'ip1', 'Sam')"
    );
    db.run("DELETE FROM vehicles WHERE id = 'v1'");
    expect(countRows(db, 'insurance_coverages')).toBe(1);
    db.run("DELETE FROM insurance_terms WHERE id = 'it1'");
    expect(countRows(db, 'insurance_coverages')).toBe(0);
    expect(countRows(db, 'insurance_term_discounts')).toBe(0);
    expect(countRows(db, 'insurance_policy_drivers')).toBe(1);
    db.run("DELETE FROM insurance_policies WHERE id = 'ip1'");
    expect(countRows(db, 'insurance_policy_drivers')).toBe(0);
  });
});

describe('deletion storage notices', () => {
  let db: Database;
  const notice = (id: string, dueAt = 1700604800) =>
    db.run(
      `INSERT INTO deletion_storage_notices (id, recipient_id, leaver_id, photo_count, due_at, created_at) VALUES ('${id}', 'u1', 'u2', 2, ${dueAt}, 1700000000000)`
    );
  beforeEach(() => {
    db = new Database(':memory:');
    db.run('PRAGMA foreign_keys = ON');
    applyMigrationsUpTo(db, migrations, migrations.length - 1);
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u1', 'a@test.invalid', 'User A')");
    db.run("INSERT INTO users (id, email, display_name) VALUES ('u2', 'b@test.invalid', 'User B')");
  });
  afterEach(() => db.close());

  test('a new notice starts unread', () => {
    notice('n1');
    expect(db.query('SELECT is_read FROM deletion_storage_notices').get()).toEqual({ is_read: 0 });
  });

  test('deletion_storage_notices_once_idx allows one notice per recipient, leaver and deadline', () => {
    notice('n1');
    expect(() => notice('n2')).toThrow(/UNIQUE constraint failed/);
    notice('n3', 1700691200);
    expect(countRows(db, 'deletion_storage_notices')).toBe(2);
  });

  test('deleting the leaver removes the notice', () => {
    notice('n1');
    db.run("DELETE FROM users WHERE id = 'u2'");
    expect(countRows(db, 'deletion_storage_notices')).toBe(0);
  });

  test('deleting the recipient removes the notice', () => {
    notice('n1');
    db.run("DELETE FROM users WHERE id = 'u1'");
    expect(countRows(db, 'deletion_storage_notices')).toBe(0);
  });
});
