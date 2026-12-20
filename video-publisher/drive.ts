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

export async function scanDriveVideos(tracker?: Tracker): Promise<DriveVideo[]> {
  console.log('  • Đang làm mới Google OAuth token...');
  const token = await getAccessToken(config.driveClientId(), config.driveClientSecret(), config.driveRefreshToken());
  console.log('  • OAuth thành công. Đang đọc danh sách folder cấp đầu...');
  const rootItems = await listChildren(token, config.driveFolderId);
  const childFolders = rootItems.filter(f => f.mimeType === 'application/vnd.google-apps.folder');
  const folderById = new Map<string, DriveFile>(childFolders.map(folder => [folder.id, folder] as const));
  const videos: DriveVideo[] = [];

  // Migrate older trackers that predate createdTime checkpoints. Fetch only
  // the known file metadata (not folder contents) so they can immediately use
  // incremental scanning instead of bootstrapping every folder again.
  if (tracker && Object.keys(tracker.entries || {}).length) {
    const missingDates = Object.values(tracker.entries).filter(entry => !entry.createdTime && entry.driveFileId);
    if (missingDates.length) {
      console.log(`  • Đang bổ sung createdTime cho ${missingDates.length} video đã có trong tracker (không quét nội dung folder)...`);
      let migrated = 0;
      for (const entry of missingDates) {
        migrated++;
        if (migrated === 1 || migrated % 10 === 0 || migrated === missingDates.length) {
          console.log(`  • Đồng bộ mốc thời gian tracker ${migrated}/${missingDates.length}...`);
        }
        const file = await getDriveFile(token, entry.driveFileId);
        if (!file) continue;
        entry.createdTime = file.createdTime || '';
        entry.fileName = file.name || entry.fileName;
        const parentId = file.parents?.find(id => folderById.has(id));
        if (parentId) entry.parentFolderId = parentId;
      }
    }
  }

  // First run (empty tracker): bootstrap the tracker once by reading
  // all folder contents. Subsequent runs use a Drive-wide createdTime query and
  // fetch contents only for folders containing genuinely new video files.
  const checkpoint = tracker ? getLatestKnownCheckpoint(tracker) : null;
  if (!tracker || !checkpoint) {
    console.log(`  • Tracker chưa có video nào; quét khởi tạo ${childFolders.length} folder.`);
    const sortedFolders = childFolders.sort((a, b) =>
      Date.parse(a.createdTime || '') - Date.parse(b.createdTime || '') || a.id.localeCompare(b.id)
    );
    let index = 0;
    for (const folder of sortedFolders) {
      index++;
      console.log(`  • Đang quét folder khởi tạo ${index}/${sortedFolders.length}: ${folder.name}`);
      const contents = await listChildren(token, folder.id);
      const videoFiles = contents.filter(f => f.mimeType.startsWith('video/') || /\\.mp4$/i.test(f.name));
      if (!videoFiles.length) continue;
      const sheets = contents.filter(f => f.mimeType === 'application/vnd.google-apps.spreadsheet');
      if (!sheets.length) {
        console.warn(`⚠️ Bỏ qua folder ${folder.name}: không tìm thấy Google Sheet metadata.`);
        continue;
      }
      const metadata = await readMetadata(token, sheets[0].id);
      for (const video of videoFiles) {
        videos.push({
          id: video.id, name: video.name, mimeType: video.mimeType, createdTime: video.createdTime,
          modifiedTime: video.modifiedTime, size: video.size, webViewLink: video.webViewLink,
          parentFolderId: folder.id, parentFolderName: folder.name, metadataFileId: sheets[0].id, metadata,
        });
      }
    }
  } else {
    console.log(`  • Checkpoint video mới nhất đã có trong tracker: ${checkpoint}`);
    console.log('  • Đang tìm trực tiếp video Drive được tạo sau checkpoint (không mở lại toàn bộ folder)...');
    const recentFiles = await listRecentVideos(token, checkpoint);
    const recentByFolder = new Map<string, DriveFile[]>();
    for (const file of recentFiles) {
      const parentId = file.parents?.find(id => folderById.has(id));
      if (!parentId) continue; // Ignore unrelated videos outside the configured autovideo folder.
      const group = recentByFolder.get(parentId) || [];
      group.push(file);
      recentByFolder.set(parentId, group);
    }
    console.log(`  • Drive tìm thấy ${recentFiles.length} video mới trên tài khoản; ${[...recentByFolder.values()].reduce((n, a) => n + a.length, 0)} video thuộc autovideo.`);

    for (const [folderId, files] of recentByFolder) {
      const folder = folderById.get(folderId)!;
      const folderMetadata = await readVideoMetadataForFolder(token, folder);
      if (!folderMetadata) continue;
      for (const video of files) {
        videos.push({
          id: video.id, name: video.name, mimeType: video.mimeType, createdTime: video.createdTime,
          modifiedTime: video.modifiedTime, size: video.size, webViewLink: video.webViewLink,
          parentFolderId: folder.id, parentFolderName: folder.name, metadataFileId: folderMetadata.metadataFileId, metadata: folderMetadata.metadata,
        });
      }
    }

    // Re-fetch only previously tracked PENDING/FAILED files, regardless of age.
    // This preserves FIFO retries and prevents a newer success from skipping an older failure.
    const actionable = Object.values(tracker.entries || {}).filter(entry =>
      [entry.facebook, entry.youtube, entry.pinterest].some(record =>
        record?.status === 'PENDING' || record?.status === 'FAILED'
      )
    );
    for (const entry of actionable) {
      if (videos.some(video => video.id === entry.driveFileId)) continue;
      const file = await getDriveFile(token, entry.driveFileId);
      if (!file || !(file.mimeType.startsWith('video/') || /\\.mp4$/i.test(file.name))) continue;
      const folderId = file.parents?.find(id => folderById.has(id)) || entry.parentFolderId || '';
      const folder = folderById.get(folderId);
      if (!folder) continue;
      let metadata = entry.metadata;
      let metadataFileId = '';
      if (!metadata?.title || !metadata?.description) {
        const recoveredMetadata = await readVideoMetadataForFolder(token, folder);
        if (!recoveredMetadata) continue;
        metadata = recoveredMetadata.metadata;
        metadataFileId = recoveredMetadata.metadataFileId;
      }
      videos.push({
        id: file.id, name: file.name, mimeType: file.mimeType, createdTime: file.createdTime || entry.createdTime,
        modifiedTime: file.modifiedTime, size: file.size, webViewLink: file.webViewLink,
        parentFolderId: folder.id, parentFolderName: folder.name, metadataFileId, metadata,
      });
    }
    console.log(`  • Đã khôi phục ${actionable.length} entry PENDING/FAILED cũ để kiểm tra retry.`);
  }

  return videos.sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || a.id.localeCompare(b.id));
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
