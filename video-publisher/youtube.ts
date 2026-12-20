import fs from 'node:fs/promises';
import { config } from './config';
import { getAccessToken } from './http';
import { youtubeProxyRequest } from './proxy-http';
import { buildYoutubeDescription, buildYoutubeTitle } from './copy';
import type { VideoMetadata } from './types';

type YoutubeUploadResponse = { id?: string; status?: { uploadStatus?: string; privacyStatus?: string } };

export async function uploadToYoutube(videoPath: string, metadata: VideoMetadata): Promise<{ id: string; url: string }> {
  const token = await getAccessToken(config.youtubeClientId(), config.youtubeClientSecret(), config.youtubeRefreshToken(), config.usProxyEnabled);
  const title = buildYoutubeTitle(metadata);
  const description = buildYoutubeDescription(metadata);
  const stat = await fs.stat(videoPath);
  const contentType = 'video/mp4';
  const initUrl = new URL('https://www.googleapis.com/upload/youtube/v3/videos');
  initUrl.searchParams.set('uploadType', 'resumable');
  initUrl.searchParams.set('part', 'snippet,status');
  initUrl.searchParams.set('notifySubscribers', 'true');

  const initBody = JSON.stringify({
    snippet: { title, description, categoryId: config.youtubeCategoryId, defaultLanguage: 'en' },
    status: { privacyStatus: config.youtubePrivacy, selfDeclaredMadeForKids: config.youtubeMadeForKids },
  });
  const initResponse = config.usProxyEnabled
    ? await youtubeProxyRequest(initUrl.toString(), {
        method: 'POST', headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8',
          'content-length': String(Buffer.byteLength(initBody)), 'x-upload-content-length': String(stat.size), 'x-upload-content-type': contentType,
        }, body: initBody,
      })
    : await fetch(initUrl, {
        method: 'POST', headers: {
          authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=UTF-8',
          'x-upload-content-length': String(stat.size), 'x-upload-content-type': contentType,
        }, body: initBody,
      }).then(async r => ({ statusCode: r.status, headers: Object.fromEntries(r.headers.entries()), body: Buffer.from(await r.arrayBuffer()) }));
  if (initResponse.statusCode < 200 || initResponse.statusCode >= 300) throw new Error(`YouTube upload init lỗi ${initResponse.statusCode}: ${initResponse.body.toString('utf8').slice(0, 1200)}`);
  const uploadUrl = initResponse.headers.location as string | undefined;
  if (!uploadUrl) throw new Error('YouTube không trả về resumable upload URL.');

  const uploadResponse = config.usProxyEnabled
    ? await youtubeProxyRequest(uploadUrl, {
        method: 'PUT', headers: { 'content-type': contentType, 'content-length': String(stat.size), authorization: `Bearer ${token}` }, filePath: videoPath,
      })
    : await fetch(uploadUrl, {
        method: 'PUT', headers: { 'content-type': contentType, 'content-length': String(stat.size) }, body: new Uint8Array(await fs.readFile(videoPath)),
      }).then(async r => ({ statusCode: r.status, body: Buffer.from(await r.arrayBuffer()) }));
  const responseText = uploadResponse.body.toString('utf8');
  if (uploadResponse.statusCode < 200 || uploadResponse.statusCode >= 300) throw new Error(`YouTube upload lỗi ${uploadResponse.statusCode}: ${responseText.slice(0, 1500)}`);
  const result = JSON.parse(responseText) as YoutubeUploadResponse;
  if (!result.id) throw new Error(`YouTube không trả về video ID: ${responseText.slice(0, 1000)}`);
  if (result.status?.privacyStatus && result.status.privacyStatus !== 'public') {
    throw new Error(`YouTube upload thành công nhưng privacyStatus=${result.status.privacyStatus}, không phải public. Mở YouTube Studio để kiểm tra video ${result.id}.`);
  }
  console.log(`🌍 YouTube visibility: ${result.status?.privacyStatus || 'đã yêu cầu public'}`);
  console.log(config.usProxyEnabled ? '🌐 YouTube upload route: US proxy' : '🌐 YouTube upload route: direct connection');
  return { id: result.id, url: `https://www.youtube.com/watch?v=${result.id}` };
}
