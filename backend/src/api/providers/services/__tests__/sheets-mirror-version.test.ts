import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { CONFIG } from '../../../../config';
import {
  FakeGoogleStore,
  makeFakeSheetsClients,
} from '../../../../test-helpers/fake-google-clients';
import {
  createTestApp,
  SETUP_TIMEOUT_MS,
  type TestApp,
} from '../../../../test-helpers/http-client';
import { backupVersionError, isNewerMajorVersion } from '../../../sync/backup-format';
import type { BackupStrategyContext } from '../../../sync/backup-strategy';
import { GoogleDriveStrategy } from '../../backup-strategies/google-drive-strategy';
import { NEWER_MIRROR_MESSAGE as FULL_REFUSAL } from '../sheets-mirror-version';

type SheetsModule = typeof import('../google-sheets-service');

const PLACEHOLDER_CREDENTIAL = 'x';
const NEWER_MIRROR_MESSAGE = 'written by a newer version of VROOM; update VROOM';
const [CURRENT_MAJOR, CURRENT_MINOR] = CONFIG.backup.currentVersion.split('.').map(Number);
const NEWER_MAJOR_VERSION = `${CURRENT_MAJOR + 1}.0.0`;
const NEWER_MINOR_VERSION = `${CURRENT_MAJOR}.${CURRENT_MINOR + 1}.0`;

let ctx: TestApp;
let store: FakeGoogleStore;
let mod: SheetsModule;

beforeEach(async () => {
  ctx = await createTestApp();
  store = new FakeGoogleStore();
  mod = await import('../google-sheets-service');
}, SETUP_TIMEOUT_MS);

function makeClients() {
  return makeFakeSheetsClients(store);
}

function sync(clients = makeClients()) {
  return new mod.GoogleSheetsService(
    PLACEHOLDER_CREDENTIAL,
    clients
  ).createOrUpdateVroomSpreadsheet(ctx.user.id, 'VROOM/Backups', 'Demo User');
}

async function seedVehicle(make: string): Promise<void> {
  const db = (await import('../../../../app-context')).appContext().asyncDb;
  const schema = await import('../../../../db/schema');
  await db
    .insert(schema.vehicles)
    .values({ userId: ctx.user.id, make, model: 'Civic', year: 2021 });
}

function spreadsheet(id: string) {
  const ss = store.spreadsheets.get(id);
  if (!ss) throw new Error(`expected spreadsheet ${id} in the fake store`);
  return ss;
}

function recordVersion(id: string, version: string): void {
  spreadsheet(id).values.set(mod.SHEET_METADATA_TAB, [
    ['version', 'timestamp', 'userId'],
    [version, '2030-01-01T00:00:00.000Z', ctx.user.id],
  ]);
}

function snapshot(id: string) {
  const ss = spreadsheet(id);
  return structuredClone({ sheets: ss.sheets, values: [...ss.values.entries()] });
}

async function mirrorWithVersion(version: string): Promise<string> {
  await seedVehicle('Toyota');
  const info = await sync();
  recordVersion(info.id, version);
  await seedVehicle('Honda');
  return info.id;
}

async function expectSyncedAsToday(id: string): Promise<void> {
  const info = await sync();
  expect(info.id).toBe(id);
  const data = await new mod.GoogleSheetsService(
    PLACEHOLDER_CREDENTIAL,
    makeClients()
  ).readSpreadsheetData(id);
  expect(data.vehicles.map((v) => v.make).sort()).toEqual(['Honda', 'Toyota']);
  expect(data.metadata.version).toBe(CONFIG.backup.currentVersion);
}

function removeTab(id: string, title: string): void {
  const ss = spreadsheet(id);
  ss.sheets = ss.sheets.filter((s) => s.title !== title);
  ss.values.delete(title);
}

function publishFromNewerRelease(id: string): void {
  const ss = spreadsheet(id);
  ss.sheets = ss.sheets.map((s) => {
    const sheetId = ss.nextSheetId;
    ss.nextSheetId += 1;
    return { sheetId, title: s.title };
  });
  recordVersion(id, NEWER_MAJOR_VERSION);
}

describe('Sheets sync checks the version the mirror recorded', () => {
  test('a mirror written by a newer major version is refused and nothing is written', async () => {
    const id = await mirrorWithVersion(NEWER_MAJOR_VERSION);
    removeTab(id, mod.SHEET_TABS.trips);
    const before = snapshot(id);
    const clients = makeClients();
    const batchUpdate = spyOn(clients.sheets.spreadsheets, 'batchUpdate');
    const valuesUpdate = spyOn(clients.sheets.spreadsheets.values, 'update');
    const valuesClear = spyOn(clients.sheets.spreadsheets.values, 'clear');

    const refusal = sync(clients);

    await expect(refusal).rejects.toThrow(NEWER_MIRROR_MESSAGE);
    await expect(refusal).rejects.toThrow(FULL_REFUSAL);
    expect(batchUpdate).not.toHaveBeenCalled();
    expect(valuesUpdate).not.toHaveBeenCalled();
    expect(valuesClear).not.toHaveBeenCalled();
    expect(snapshot(id)).toEqual(before);
  });

  test('a mirror written by the same version syncs as today', async () => {
    const id = await mirrorWithVersion(CONFIG.backup.currentVersion);
    await expectSyncedAsToday(id);
  });

  test('a mirror written by a newer minor of the same major syncs as today', async () => {
    const id = await mirrorWithVersion(NEWER_MINOR_VERSION);
    await expectSyncedAsToday(id);
  });

  test('a mirror whose recorded version is not a version number syncs as today', async () => {
    const id = await mirrorWithVersion('legacy');
    await expectSyncedAsToday(id);
  });

  test('a mirror written by an older version syncs as today', async () => {
    const id = await mirrorWithVersion('3.1.0');
    await expectSyncedAsToday(id);
  });

  test('a mirror with an empty recorded version syncs as today', async () => {
    const id = await mirrorWithVersion('');
    await expectSyncedAsToday(id);
  });

  test('a mirror without a Metadata tab syncs as today', async () => {
    await seedVehicle('Toyota');
    const { id } = await sync();
    removeTab(id, mod.SHEET_METADATA_TAB);
    await seedVehicle('Honda');
    await expectSyncedAsToday(id);
  });

  test('a mirror a newer release published after the version check is left as it published it', async () => {
    const id = await mirrorWithVersion(CONFIG.backup.currentVersion);
    const clients = makeClients();
    const spreadsheets = clients.sheets.spreadsheets;
    const batchUpdate = spreadsheets.batchUpdate.bind(spreadsheets);
    let published: ReturnType<typeof snapshot> | undefined;
    spreadsheets.batchUpdate = ((params: Parameters<typeof batchUpdate>[0]) => {
      if (!published) {
        publishFromNewerRelease(id);
        published = snapshot(id);
      }
      return batchUpdate(params);
    }) as typeof spreadsheets.batchUpdate;

    await expect(sync(clients)).rejects.toThrow(FULL_REFUSAL);

    expect(published).toBeDefined();
    expect(snapshot(id)).toEqual(published as ReturnType<typeof snapshot>);
  });

  test('the refusal does not quote the recorded version cell', async () => {
    const cell = `${CURRENT_MAJOR + 1}.0.0`;
    await mirrorWithVersion(cell);

    const error = (await sync().catch((err: unknown) => err)) as Error;

    expect(error.message).toBe(FULL_REFUSAL);
    expect(error.message).not.toContain(cell);
  });
});

describe('only a newer major counts as a newer mirror; restore keeps its own rule', () => {
  test('isNewerMajorVersion is true only for a parseable newer major', () => {
    expect(isNewerMajorVersion(NEWER_MAJOR_VERSION)).toBe(true);
    expect(isNewerMajorVersion(NEWER_MINOR_VERSION)).toBe(false);
    expect(isNewerMajorVersion(CONFIG.backup.currentVersion)).toBe(false);
    expect(isNewerMajorVersion('legacy')).toBe(false);
    expect(isNewerMajorVersion(undefined)).toBe(false);
  });

  test('restore still refuses a newer minor and a malformed version', () => {
    expect(backupVersionError(NEWER_MINOR_VERSION)).not.toBeNull();
    expect(backupVersionError('legacy')).not.toBeNull();
    expect(backupVersionError(CONFIG.backup.currentVersion)).toBeNull();
  });
});

describe('the scheduled Google Drive backup reports the refusal', () => {
  function strategyContext(): BackupStrategyContext {
    return {
      userId: ctx.user.id,
      displayName: 'Demo User',
      providerId: 'prov-1',
      providerRow: {
        id: 'prov-1',
        config: { providerRootPath: 'VROOM' },
      } as BackupStrategyContext['providerRow'],
      decryptedCredentials: { refreshToken: PLACEHOLDER_CREDENTIAL },
      providerConfig: {
        enabled: false,
        folderPath: 'Backups',
        retentionCount: 10,
        sheetsSyncEnabled: true,
      },
      zipBuffer: Buffer.from('zip'),
    };
  }

  test('the sheets capability fails with the newer-version message', async () => {
    const strategy = new GoogleDriveStrategy({
      createDriveProvider: () => {
        throw new Error('ZIP upload is off in this test');
      },
      createSheetsService: (credential) => new mod.GoogleSheetsService(credential, makeClients()),
    });
    const first = await strategy.execute(strategyContext());
    expect(first.success).toBe(true);
    const id = String(first.capabilities.sheets?.metadata?.spreadsheetId);
    recordVersion(id, NEWER_MAJOR_VERSION);
    const before = snapshot(id);

    const result = await strategy.execute(strategyContext());

    expect(result.success).toBe(false);
    expect(result.capabilities.sheets?.success).toBe(false);
    expect(result.capabilities.sheets?.message).toContain(NEWER_MIRROR_MESSAGE);
    expect(snapshot(id)).toEqual(before);
  });
});
