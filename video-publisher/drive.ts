import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
import { getAccessToken, googleApi } from './http';
import type { DriveVideo, VideoMetadata } from './types';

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

export async function scanDriveVideos(): Promise<DriveVideo[]> {
  const token = await getAccessToken(config.driveClientId(), config.driveClientSecret(), config.driveRefreshToken());
  const folders = await listChildren(token, config.driveFolderId);
  const childFolders = folders.filter(f => f.mimeType === 'application/vnd.google-apps.folder');
  const videos: DriveVideo[] = [];

  for (const folder of childFolders) {
    const contents = await listChildren(token, folder.id);
    const videoFiles = contents.filter(f => f.mimeType.startsWith('video/') || /\.mp4$/i.test(f.name));
    const sheets = contents.filter(f => f.mimeType === 'application/vnd.google-apps.spreadsheet');
    if (!videoFiles.length) continue;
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
