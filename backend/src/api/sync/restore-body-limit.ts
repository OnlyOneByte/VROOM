import { BACKUP_MAX_PHOTO_MB_CEILING, CONFIG } from '../../config';
import { bodyLimit } from '../../middleware/body-limit';

const MB = 1024 * 1024;
const MULTIPART_FORM_HEADROOM = MB;
const BACKUP_DATA_BUDGET = CONFIG.backup.maxUploadSize - CONFIG.backup.maxPhotoBytes;

export const RESTORE_MAX_BODY_SIZE = CONFIG.backup.maxUploadSize + MULTIPART_FORM_HEADROOM;

export const LARGEST_BACKUP_ANY_SERVER_MAKES =
  BACKUP_DATA_BUDGET + BACKUP_MAX_PHOTO_MB_CEILING * MB + MULTIPART_FORM_HEADROOM;

const wholeMB = (bytes: number) => Math.ceil(bytes / MB);

export function restoreTooLargeMessage(receivedBytes: number | null): string {
  const limitMB = wholeMB(CONFIG.backup.maxUploadSize);
  const photoMB = wholeMB(CONFIG.backup.maxPhotoBytes);
  const size =
    receivedBytes === null ? 'This backup is' : `This ${wholeMB(receivedBytes)} MB backup is`;
  return (
    `${size} over the ${limitMB} MB this server can restore ` +
    `(${wholeMB(BACKUP_DATA_BUDGET)} MB plus BACKUP_MAX_PHOTO_MB=${photoMB}). ` +
    'Restore a backup made without photos, or ask the server admin to raise BACKUP_MAX_PHOTO_MB.'
  );
}

export const RESTORE_PART_MAX_BYTES = 50 * MB;

export const RESTORE_PART_PATH = /^\/api(?:\/v1)?\/sync\/restore\/uploads\/[^/]+\/parts\/[^/]+$/;

export const restorePartBodyLimit = bodyLimit({
  maxSize: RESTORE_PART_MAX_BYTES,
  code: 'BACKUP_TOO_LARGE',
  message: `A part of a restore upload can be at most ${RESTORE_PART_MAX_BYTES / MB} MB.`,
});

export const restoreBodyLimit = bodyLimit({
  maxSize: RESTORE_MAX_BODY_SIZE,
  code: 'BACKUP_TOO_LARGE',
  message: restoreTooLargeMessage,
});
