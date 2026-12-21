import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
import { getAccessToken, googleApi } from './http';
import type { DriveVideo, Tracker, VideoMetadata } from './types';

type DriveFile = { id: string; name: string; mimeType: string; createdTime: string; modifiedTime?: string; size?: string; webViewLink?: string; parents?: string[] };
type DriveList = { files?: DriveFile[]; nextPageToken?: string };

async function listChildren(token: string, parentId: string): Promise<DriveFile[]> {
  const all: DriveFile[] = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q: `'${parentId}' in parents and trashed = false`,
      pageSize: '1000',
      orderBy: 'createdTime',
      fields: 'nextPageToken,files(id,name,mimeType,createdTime,modifiedTime,size,webViewLink,parents)',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const result = await googleApi<DriveList>(`https://www.googleapis.com/drive/v3/files?${params}`, token);
    all.push(...(result.files || []));
    pageToken = result.nextPageToken || '';
  } while (pageToken);
  return all;
}

function parseSheetRows(rows: string[][]): VideoMetadata {
  if (!rows.length) throw new Error('Google Sheet metadata đang trống.');
  const header = rows[0].map(v => String(v || '').trim().toLowerCase());
  const values = rows[1] || [];
  const get = (key: string) => {
    const index = header.indexOf(key);
    return index >= 0 ? String(values[index] || '').trim() : '';
  };
  const metadata: VideoMetadata = {
    title: get('title'), description: get('description'), cta: get('cta'), hashtag: get('hashtag'), url: get('url'),
  };
  if (!metadata.title || !metadata.description) throw new Error('Metadata cần có ít nhất title và description trong hai cột tương ứng.');
  return metadata;
}

async function readMetadata(token: string, spreadsheetId: string): Promise<VideoMetadata> {
  const range = encodeURIComponent('A1:E5');
  const result = await googleApi<{ values?: string[][] }>(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${range}?valueRenderOption=FORMATTED_VALUE`, token,
  );
  return parseSheetRows(result.values || []);
}

function getLatestKnownCheckpoint(tracker: Tracker): string | null {
  // Use the newest video already known to the tracker as the incremental
  // boundary. Older PENDING/FAILED records are fetched individually below,
  // so they do not force another full scan of every Drive folder.
  const latest = Object.values(tracker.entries || {}).reduce((value, entry) => {
    const time = Date.parse(entry.createdTime || '');
    return Number.isFinite(time) && time > value ? time : value;
  }, 0);
  return latest ? new Date(latest).toISOString() : null;
}

async function listRecentVideos(token: string, createdAfter: string): Promise<DriveFile[]> {
  const all: DriveFile[] = [];
  let pageToken = '';
  do {
    // Drive rejects orderBy when the query contains fullText terms.
    // Use structured fields only so results can be sorted oldest-first.
    // `name contains` also catches MP4 files whose MIME type is generic
    // (for example application/octet-stream).
    const overlapTime = new Date(Math.max(0, Date.parse(createdAfter) - 2000)).toISOString();
    const q = `trashed = false and createdTime > '${overlapTime}' and (mimeType contains 'video/' or name contains '.mp4' or name contains '.MP4')`;
    const params = new URLSearchParams({
      q,
      pageSize: '1000',
      orderBy: 'createdTime',
      fields: 'nextPageToken,files(id,name,mimeType,createdTime,modifiedTime,size,webViewLink,parents)',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const result = await googleApi<DriveList>(`https://www.googleapis.com/drive/v3/files?${params}`, token);
    all.push(...(result.files || []));
    pageToken = result.nextPageToken || '';
  } while (pageToken);
  return all;
}

async function getDriveFile(token: string, fileId: string): Promise<DriveFile | null> {
  try {
    return await googleApi<DriveFile>(
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,createdTime,modifiedTime,size,webViewLink,parents&supportsAllDrives=true`,
      token,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/Google API (404|410):/.test(message)) {
      console.warn(`⚠️ Video cũ ${fileId} không còn trên Drive (404/410); giữ nguyên tracker, không tự xóa lịch sử.`);
      return null;
    }
    throw error;
  }
}

async function readVideoMetadataForFolder(token: string, folder: DriveFile): Promise<{ metadata: VideoMetadata; metadataFileId: string } | null> {
  const contents = await listChildren(token, folder.id);
  const sheets = contents.filter(f => f.mimeType === 'application/vnd.google-apps.spreadsheet');
  if (!sheets.length) {
    console.warn(`⚠️ Bỏ qua folder ${folder.name}: không tìm thấy Google Sheet metadata.`);
    return null;
  }
  return { metadata: await readMetadata(token, sheets[0].id), metadataFileId: sheets[0].id };
}


type DriveChange = { fileId: string; removed?: boolean; file?: DriveFile & { trashed?: boolean } };
type DriveChangesPage = { changes?: DriveChange[]; nextPageToken?: string; newStartPageToken?: string };
type DriveIndexState = {
  version: 1;
  updatedAt: string;
  pageToken: string;
  videos: Record<string, DriveVideo>;
};

function isDownloadableVideo(file: DriveFile): boolean {
  // Google Workspace files can have arbitrary names; they are never binary MP4s.
  if (file.mimeType.startsWith('application/vnd.google-apps.')) return false;
  return file.mimeType.startsWith('video/') || /\.mp4$/i.test(file.name);
}

function driveIndexPath(): string {
  return path.join(path.dirname(config.trackerFile), 'drive-video-index.json');
}

async function loadDriveIndex(): Promise<DriveIndexState | null> {
  try {
    const parsed = JSON.parse(await fs.readFile(driveIndexPath(), 'utf8')) as DriveIndexState;
    if (parsed.version !== 1 || !parsed.pageToken || !parsed.videos) return null;
    return parsed;
  } catch { return null; }
}

async function saveDriveIndex(state: DriveIndexState): Promise<void> {
  state.updatedAt = new Date().toISOString();
  const file = driveIndexPath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, JSON.stringify(state), 'utf8');
  await fs.rename(temp, file);
}

async function getChangesStartToken(token: string): Promise<string> {
  const params = new URLSearchParams({
    supportsAllDrives: 'true',
    fields: 'startPageToken',
  });
  const result = await googleApi<{ startPageToken?: string }>(
    `https://www.googleapis.com/drive/v3/changes/startPageToken?${params}`, token,
  );
  if (!result.startPageToken) throw new Error('Google Drive không trả về Changes startPageToken.');
  return result.startPageToken;
}

async function readDriveChanges(token: string, startToken: string): Promise<{ changes: DriveChange[]; nextToken: string }> {
  const changes: DriveChange[] = [];
  let pageToken = startToken;
  let nextToken = '';
  do {
    const params = new URLSearchParams({
      pageToken,
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      fields: 'nextPageToken,newStartPageToken,changes(fileId,removed,file(id,name,mimeType,createdTime,modifiedTime,size,webViewLink,parents,trashed))',
    });
    const page = await googleApi<DriveChangesPage>(
      `https://www.googleapis.com/drive/v3/changes?${params}`, token,
    );
    changes.push(...(page.changes || []));
    if (page.nextPageToken) pageToken = page.nextPageToken;
    else {
      nextToken = page.newStartPageToken || '';
      break;
    }
  } while (true);
  if (!nextToken) throw new Error('Google Drive Changes API không trả về newStartPageToken.');
  return { changes, nextToken };
}

async function metadataForFolder(
  token: string, folder: DriveFile, cache: Map<string, { metadata: VideoMetadata; metadataFileId: string } | null>,
): Promise<{ metadata: VideoMetadata; metadataFileId: string } | null> {
  if (cache.has(folder.id)) return cache.get(folder.id)!;
  const value = await readVideoMetadataForFolder(token, folder);
  cache.set(folder.id, value);
  return value;
}

async function makeDriveVideo(
  token: string, file: DriveFile, folderById: Map<string, DriveFile>,
  cache: Map<string, { metadata: VideoMetadata; metadataFileId: string } | null>,
): Promise<DriveVideo | null> {
  if (!isDownloadableVideo(file)) return null;
  const parentId = file.parents?.find(id => folderById.has(id));
  if (!parentId) return null;
  const folder = folderById.get(parentId)!;
  const meta = await metadataForFolder(token, folder, cache);
  if (!meta) return null;
  return {
    id: file.id, name: file.name, mimeType: file.mimeType, createdTime: file.createdTime || '',
    modifiedTime: file.modifiedTime, size: file.size, webViewLink: file.webViewLink,
    parentFolderId: folder.id, parentFolderName: folder.name,
    metadataFileId: meta.metadataFileId, metadata: meta.metadata,
  };
}

export async function scanDriveVideos(tracker?: Tracker): Promise<DriveVideo[]> {
  console.log('  • Đang làm mới Google OAuth token...');
  const token = await getAccessToken(config.driveClientId(), config.driveClientSecret(), config.driveRefreshToken());
  console.log('  • OAuth thành công. Đang đọc danh sách folder cấp đầu...');
  const rootItems = await listChildren(token, config.driveFolderId);
  const childFolders = rootItems.filter(f => f.mimeType === 'application/vnd.google-apps.folder');
  const folderById = new Map<string, DriveFile>(childFolders.map(folder => [folder.id, folder] as const));
  const metadataCache = new Map<string, { metadata: VideoMetadata; metadataFileId: string } | null>();

  let state = await loadDriveIndex();

  // Bootstrap exactly once. Capture the change token before the initial folder
  // scan, then replay changes made during that scan before committing the token.
  if (!state) {
    console.log(`  • Chưa có Drive index; quét khởi tạo ${childFolders.length} folder một lần duy nhất...`);
    const bootstrapToken = await getChangesStartToken(token);
    const videos: Record<string, DriveVideo> = {};
    const sortedFolders = [...childFolders].sort((a, b) =>
      Date.parse(a.createdTime || '') - Date.parse(b.createdTime || '') || a.id.localeCompare(b.id)
    );
    for (let i = 0; i < sortedFolders.length; i++) {
      const folder = sortedFolders[i];
      console.log(`  • Bootstrap folder ${i + 1}/${sortedFolders.length}: ${folder.name}`);
      const contents = await listChildren(token, folder.id);
      const videoFiles = contents.filter(isDownloadableVideo);
      if (!videoFiles.length) continue;
      const meta = await metadataForFolder(token, folder, metadataCache);
      if (!meta) continue;
      for (const file of videoFiles) {
        videos[file.id] = {
          id: file.id, name: file.name, mimeType: file.mimeType, createdTime: file.createdTime || '',
          modifiedTime: file.modifiedTime, size: file.size, webViewLink: file.webViewLink,
          parentFolderId: folder.id, parentFolderName: folder.name,
          metadataFileId: meta.metadataFileId, metadata: meta.metadata,
        };
      }
    }
    const replay = await readDriveChanges(token, bootstrapToken);
    for (const change of replay.changes) {
      if (change.removed || change.file?.trashed) {
        delete videos[change.fileId];
        continue;
      }
      if (!change.file) continue;
      const next = await makeDriveVideo(token, change.file, folderById, metadataCache);
      if (next) videos[next.id] = next;
      else delete videos[change.fileId];
    }
    state = {
      version: 1, updatedAt: new Date().toISOString(),
      pageToken: replay.nextToken, videos,
    };
    await saveDriveIndex(state);
    console.log(`  • Bootstrap hoàn tất: đã index ${Object.keys(videos).length} video. Các lần sau chỉ đọc Drive Changes.`);
  } else {
    console.log(`  • Drive index đã có ${Object.keys(state.videos).length} video; chỉ đọc thay đổi mới, không quét lại nội dung folder.`);
    try {
      const delta = await readDriveChanges(token, state.pageToken);
      for (const change of delta.changes) {
        if (change.removed || change.file?.trashed) {
          delete state.videos[change.fileId];
          continue;
        }
        if (!change.file) continue;
        const next = await makeDriveVideo(token, change.file, folderById, metadataCache);
        if (next) state.videos[next.id] = next;
        else delete state.videos[change.fileId];
      }
      state.pageToken = delta.nextToken;
      await saveDriveIndex(state);
      console.log(`  • Drive Changes: nhận ${delta.changes.length} thay đổi; index hiện có ${Object.keys(state.videos).length} video.`);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/Google API 410:|page token.*(expired|invalid)|start page token/i.test(message)) throw error;
      console.warn('⚠️ Drive Changes token đã hết hạn; thực hiện bootstrap lại index một lần để đồng bộ, không đánh dấu hết video.');
      const bootstrapToken = await getChangesStartToken(token);
      const videos: Record<string, DriveVideo> = {};
      for (let i = 0; i < childFolders.length; i++) {
        const folder = childFolders[i];
        console.log(`  • Rebuild index folder ${i + 1}/${childFolders.length}: ${folder.name}`);
        const contents = await listChildren(token, folder.id);
        const videoFiles = contents.filter(isDownloadableVideo);
        if (!videoFiles.length) continue;
        const meta = await metadataForFolder(token, folder, metadataCache);
        if (!meta) continue;
        for (const file of videoFiles) {
          videos[file.id] = {
            id: file.id, name: file.name, mimeType: file.mimeType, createdTime: file.createdTime || '',
            modifiedTime: file.modifiedTime, size: file.size, webViewLink: file.webViewLink,
            parentFolderId: folder.id, parentFolderName: folder.name,
            metadataFileId: meta.metadataFileId, metadata: meta.metadata,
          };
        }
      }
      const replay = await readDriveChanges(token, bootstrapToken);
      for (const change of replay.changes) {
        if (change.removed || change.file?.trashed) { delete videos[change.fileId]; continue; }
        if (!change.file) continue;
        const next = await makeDriveVideo(token, change.file, folderById, metadataCache);
        if (next) videos[next.id] = next;
        else delete videos[change.fileId];
      }
      state = { version: 1, updatedAt: new Date().toISOString(), pageToken: replay.nextToken, videos };
      await saveDriveIndex(state);
    }
  }

  // Recover tracked actionable items missing from the central index (e.g. old
  // tracker records created before this index existed). Only fetch those IDs.
  if (tracker) {
    const actionable = Object.values(tracker.entries || {}).filter(entry =>
      [entry.facebook, entry.youtube, entry.pinterest].some(record =>
        record?.status === 'PENDING' || record?.status === 'FAILED'
      )
    );
    for (const entry of actionable) {
      if (state.videos[entry.driveFileId]) continue;
      const file = await getDriveFile(token, entry.driveFileId);
      if (!file || !isDownloadableVideo(file)) continue;
      const parentId = file.parents?.find(id => folderById.has(id)) || entry.parentFolderId || '';
      const folder = folderById.get(parentId);
      if (!folder) continue;
      const next = await makeDriveVideo(token, file, folderById, metadataCache);
      if (next) state.videos[next.id] = next;
    }
    if (actionable.length) await saveDriveIndex(state);
  }

  const result = Object.values(state.videos).sort((a, b) =>
    Date.parse(a.createdTime) - Date.parse(b.createdTime) || a.id.localeCompare(b.id)
  );
  console.log(`  • Drive index trả về ${result.length} video hợp lệ; không quét lại hàng trăm folder ở các lần chạy tiếp theo.`);
  return result;
}

export async function downloadDriveVideo(fileId: string, fileName: string): Promise<string> {
  const token = await getAccessToken(config.driveClientId(), config.driveClientSecret(), config.driveRefreshToken());
  const response = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`, {
    headers: { authorization: `Bearer ${token}` },
  });
  if (!response.ok) throw new Error(`Không tải được video từ Drive (${response.status}): ${(await response.text()).slice(0, 500)}`);
  await fs.mkdir(config.tempDir, { recursive: true });
  const safeName = fileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  const output = path.join(config.tempDir, `${fileId}_${safeName}`);
  await fs.writeFile(output, Buffer.from(await response.arrayBuffer()));
  return output;
}
