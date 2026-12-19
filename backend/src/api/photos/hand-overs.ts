import { sql } from 'drizzle-orm';
import { appContext, repos } from '../../app-context';
import { rawAll } from '../../db/dialect';
import { NotFoundError, ValidationError } from '../../errors';
import { extractErrorMessage } from '../../utils/error-handling';
import { logger } from '../../utils/logger';
import { storageProviderRegistry } from '../providers/domains/storage/registry';
import {
  capabilitiesOf,
  ENTITY_TO_CATEGORY,
  isImageMimeType,
} from '../providers/domains/storage/storage-provider';
import { handOverRules } from '../transfers/hand-over-rules';
import { copiedToOwner, handedOver, stillValid } from './hand-over-source';
import { addPendingBackupRefs } from './photo-service';

interface Waiting {
  photo_id: string;
  user_id: string;
  entity_type: string;
  mime_type: string;
}

export async function queueHandOverCopies(limit: number): Promise<void> {
  const waiting = await rawAll<Waiting>(
    appContext().asyncDb,
    sql`select distinct r.photo_id, p.user_id, p.entity_type, p.mime_type from ${handedOver}
      where ${stillValid} and not ${copiedToOwner(sql``)} limit ${limit}`
  );
  for (const photo of waiting) {
    const category = ENTITY_TO_CATEGORY[photo.entity_type];
    if (!category) continue;
    try {
      const { provider, providerId } = await storageProviderRegistry.getDefaultProvider(
        photo.user_id,
        category
      );
      if (capabilitiesOf(provider).arbitraryFiles || isImageMimeType(photo.mime_type)) {
        await repos().photoRefs.create({
          photoId: photo.photo_id,
          providerId,
          storageRef: '',
          status: 'pending',
        });
      }
      await addPendingBackupRefs(photo.photo_id, photo.user_id, category, photo.mime_type);
    } catch (error) {
      if (!(error instanceof ValidationError) && !(error instanceof NotFoundError)) throw error;
      logger.debug('Photo hand-over: no storage to copy into yet', { photoId: photo.photo_id });
    }
  }
}

interface Finished {
  ref_id: string;
  provider_id: string;
  storage_ref: string;
  from_user_id: string;
}

export async function finishHandOvers(limit: number): Promise<void> {
  const finished = await rawAll<Finished>(
    appContext().asyncDb,
    sql`select h.ref_id, r.provider_id, r.storage_ref, t.from_user_id from ${handedOver}
      where ${stillValid} and ${copiedToOwner(sql` and o.status = 'active'`)} limit ${limit}`
  );
  const deleteOriginals = handOverRules().copiedOriginals === 'delete';
  for (const ref of finished) {
    if (deleteOriginals) await deleteOriginal(ref);
    await repos().photoRefs.deleteByIds([ref.ref_id]);
  }
}

async function deleteOriginal(ref: Finished): Promise<void> {
  try {
    const provider = await storageProviderRegistry.getProvider(ref.provider_id, ref.from_user_id);
    await provider.delete({ providerType: provider.type, externalId: ref.storage_ref });
  } catch (error) {
    logger.warn('Photo hand-over: could not remove the original copy', {
      refId: ref.ref_id,
      error: extractErrorMessage(error),
    });
  }
}
