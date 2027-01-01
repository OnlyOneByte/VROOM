import type { Readable } from 'node:stream';
import { drive, type drive_v3 } from '@googleapis/drive';
import { OAuth2Client } from 'google-auth-library';
import { CONFIG } from '../../../config';
import { SyncError, SyncErrorCode } from '../../../errors';
import { OPERATION_TIMEOUTS } from '../../../utils/timeout';
import {
  type DownloadOptions,
  fileParts,
  readWithinSize,
  transferTimeoutMs,
  UploadHttpError,
} from '../domains/storage/storage-provider';
import { keepGoogleSdkDebugLoggingOff } from './google-sdk-logging';

keepGoogleSdkDebugLoggingOff();

interface DriveFolder {
  id: string;
  name: string;
  parents?: string[];
  webViewLink?: string;
}

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents?: string[];
  webViewLink?: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
}

function escapeDriveQuery(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

async function* driveChunks(file: {
  path: string;
  size: number;
}): AsyncGenerator<{ range: string; data: Buffer; end: number }> {
  if (file.size === 0) {
    yield { range: 'bytes */0', data: Buffer.alloc(0), end: -1 };
    return;
  }
  for await (const { offset, data } of fileParts(file.path, file.size)) {
    const end = offset + data.length - 1;
    yield { range: `bytes ${offset}-${end}/${file.size}`, data, end };
  }
}

async function uploadFailure(step: string, res: Response): Promise<UploadHttpError> {
  const text = await res.text().catch(() => '');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = undefined;
  }
  return new UploadHttpError(step, res.status, data);
}

export interface DriveUploadEndpoint {
  url: string;
  accessToken: () => Promise<string>;
}

const DRIVE_UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FILE_FIELDS = 'id, name, mimeType, parents, webViewLink, size, createdTime, modifiedTime';

export class GoogleDriveService {
  private drive: drive_v3.Drive;
  private uploadEndpoint: DriveUploadEndpoint;

  constructor(
    refreshToken: string,
    driveClient?: drive_v3.Drive,
    uploadEndpoint?: DriveUploadEndpoint
  ) {
    const oauth2Client = new OAuth2Client(
      CONFIG.auth.googleClientId,
      CONFIG.auth.googleClientSecret,
      CONFIG.auth.googleStorageRedirectUri
    );
    oauth2Client.setCredentials({
      refresh_token: refreshToken,
    });
    this.uploadEndpoint = uploadEndpoint ?? {
      url: DRIVE_UPLOAD_URL,
      accessToken: async () => {
        const { token } = await oauth2Client.getAccessToken();
        if (!token) throw new SyncError(SyncErrorCode.AUTH_INVALID, 'Google Drive gave no token');
        return token;
      },
    };
    this.drive =
      driveClient ??
      drive({
        version: 'v3',
        auth: oauth2Client,
        timeout: OPERATION_TIMEOUTS.DOWNLOAD,
      });
  }

  async uploadFileFromPath(
    fileName: string,
    file: { path: string; size: number },
    mimeType: string,
    parentFolderId?: string
  ): Promise<DriveFile> {
    const fields = encodeURIComponent(FILE_FIELDS);
    const start = await fetch(`${this.uploadEndpoint.url}?uploadType=resumable&fields=${fields}`, {
      method: 'POST',
      headers: {
        authorization: await this.bearer(),
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': mimeType,
        'x-upload-content-length': String(file.size),
      },
      body: JSON.stringify({
        name: fileName,
        ...(parentFolderId && { parents: [parentFolderId] }),
      }),
      signal: AbortSignal.timeout(OPERATION_TIMEOUTS.DOWNLOAD),
    });
    const session = start.headers.get('location');
    if (!start.ok || !session) throw await uploadFailure('Google Drive upload start', start);
    await start.body?.cancel();

    for await (const { range, data, end } of driveChunks(file)) {
      const res = await fetch(session, {
        method: 'PUT',
        headers: { authorization: await this.bearer(), 'content-range': range },
        body: data,
        signal: AbortSignal.timeout(transferTimeoutMs(data.length)),
      });
      if (res.ok) return (await res.json()) as DriveFile;
      if (res.status !== 308 || res.headers.get('range') !== `bytes=0-${end}`) {
        throw await uploadFailure('Google Drive upload', res);
      }
      await res.body?.cancel();
    }
    throw new SyncError(SyncErrorCode.NETWORK_ERROR, 'Google Drive did not confirm the upload');
  }

  private async bearer(): Promise<string> {
    return `Bearer ${await this.uploadEndpoint.accessToken()}`;
  }

  async findFolder(name: string, parentId?: string): Promise<DriveFolder | null> {
    const escapedName = escapeDriveQuery(name);
    const parent = escapeDriveQuery(parentId ?? 'root');
    const query = `name='${escapedName}' and '${parent}' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false`;

    const response = await this.drive.files.list({
      q: query,
      fields: 'files(id, name, parents, webViewLink)',
    });

    const folders = response.data.files;
    if (folders && folders.length > 0) {
      const folder = folders[0];
      return {
        id: folder.id || '',
        name: folder.name || '',
        parents: folder.parents,
        webViewLink: folder.webViewLink,
      } as DriveFolder;
    }
    return null;
  }

  async createFolder(name: string, parentId?: string): Promise<DriveFolder> {
    const folderMetadata: drive_v3.Schema$File = {
      name,
      mimeType: 'application/vnd.google-apps.folder',
    };

    if (parentId) {
      folderMetadata.parents = [parentId];
    }

    const response = await this.drive.files.create({
      requestBody: folderMetadata,
      fields: 'id, name, parents, webViewLink',
    });

    if (!response.data) {
      throw new SyncError(SyncErrorCode.NETWORK_ERROR, 'Failed to create folder in Google Drive');
    }

    return response.data as DriveFolder;
  }

  async listFilesInFolder(folderId: string): Promise<DriveFile[]> {
    const allFiles: DriveFile[] = [];
    let pageToken: string | undefined;

    do {
      const response = await this.drive.files.list({
        q: `'${folderId}' in parents and trashed=false`,
        fields:
          'nextPageToken, files(id, name, mimeType, parents, webViewLink, size, createdTime, modifiedTime)',
        orderBy: 'modifiedTime desc',
        pageSize: 100,
        pageToken,
      });

      const files = (response.data.files || []).map((file) => ({
        id: file.id || '',
        name: file.name || '',
        mimeType: file.mimeType || '',
        parents: file.parents,
        webViewLink: file.webViewLink,
        size: file.size,
        createdTime: file.createdTime,
        modifiedTime: file.modifiedTime,
      })) as DriveFile[];

      allFiles.push(...files);
      pageToken = response.data.nextPageToken ?? undefined;
    } while (pageToken);

    return allFiles;
  }

  async moveFile(fileId: string, newParentId: string, oldParentId: string): Promise<void> {
    await this.drive.files.update({
      fileId,
      addParents: newParentId,
      removeParents: oldParentId,
    });
  }

  async uploadFile(
    fileName: string,
    fileContent: Buffer | string,
    mimeType: string,
    parentFolderId?: string
  ): Promise<DriveFile> {
    const fileMetadata: drive_v3.Schema$File = { name: fileName };
    if (parentFolderId) {
      fileMetadata.parents = [parentFolderId];
    }

    const { Readable } = await import('node:stream');
    const buffer = Buffer.isBuffer(fileContent) ? fileContent : Buffer.from(fileContent);
    const stream = Readable.from(buffer);

    const response = await this.drive.files.create({
      requestBody: fileMetadata,
      media: { mimeType, body: stream },
      fields: FILE_FIELDS,
    });

    if (!response.data) {
      throw new SyncError(SyncErrorCode.NETWORK_ERROR, 'Failed to upload file to Google Drive');
    }

    return response.data as DriveFile;
  }

  async deleteFile(fileId: string): Promise<void> {
    await this.drive.files.delete({ fileId });
  }

  async getFileSize(fileId: string): Promise<number> {
    const response = await this.drive.files.get({ fileId, fields: 'size' });
    return Number(response.data.size ?? 0);
  }

  async downloadFile(fileId: string, options?: DownloadOptions): Promise<Buffer> {
    if (options?.maxBytes === undefined) {
      const response = await this.drive.files.get(
        { fileId, alt: 'media' },
        { responseType: 'arraybuffer' }
      );
      return Buffer.from(response.data as ArrayBuffer);
    }
    const download = new AbortController();
    const response = await this.drive.files
      .get({ fileId, alt: 'media' }, { responseType: 'stream', signal: download.signal })
      .catch((error: unknown) => {
        throw withParsedErrorBody(error);
      });
    const body = response.data as unknown as Readable;
    return readWithinSize(body, undefined, options, () => {
      download.abort();
      body.destroy();
    });
  }

  async folderExists(folderId: string): Promise<boolean> {
    try {
      const response = await this.drive.files.get({
        fileId: folderId,
        fields: 'id, trashed',
      });
      return !!response.data.id && !response.data.trashed;
    } catch {
      return false;
    }
  }
}

export function withParsedErrorBody(error: unknown): unknown {
  const response = (error as { response?: { data?: unknown } } | null)?.response;
  if (!response || typeof response.data !== 'string') return error;
  try {
    response.data = JSON.parse(response.data);
  } catch {
    return error;
  }
  return error;
}
