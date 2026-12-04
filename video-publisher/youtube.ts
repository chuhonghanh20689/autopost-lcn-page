import fs from 'node:fs/promises';
import { config } from './config';
import { getAccessToken } from './http';
import { buildYoutubeDescription, buildYoutubeTitle } from './copy';
import type { VideoMetadata } from './types';

type YoutubeUploadResponse = { id?: string; status?: { uploadStatus?: string; privacyStatus?: string } };

export async function uploadToYoutube(videoPath: string, metadata: VideoMetadata): Promise<{ id: string; url: string }> {
  const token = await getAccessToken(config.youtubeClientId(), config.youtubeClientSecret(), config.youtubeRefreshToken());
  const title = buildYoutubeTitle(metadata);
  const description = buildYoutubeDescription(metadata);
  const stat = await fs.stat(videoPath);
  const contentType = 'video/mp4';
  const initUrl = new URL('https://www.googleapis.com/upload/youtube/v3/videos');
  initUrl.searchParams.set('uploadType', 'resumable');
  initUrl.searchParams.set('part', 'snippet,status');
  initUrl.searchParams.set('notifySubscribers', 'true');

  const initResponse = await fetch(initUrl, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json; charset=UTF-8',
      'x-upload-content-length': String(stat.size),
      'x-upload-content-type': contentType,
    },
    body: JSON.stringify({
      snippet: { title, description, categoryId: config.youtubeCategoryId, defaultLanguage: 'en' },
      status: { privacyStatus: config.youtubePrivacy, selfDeclaredMadeForKids: config.youtubeMadeForKids },
    }),
  });
  if (!initResponse.ok) throw new Error(`YouTube upload init lỗi ${initResponse.status}: ${(await initResponse.text()).slice(0, 1200)}`);
  const uploadUrl = initResponse.headers.get('location');
  if (!uploadUrl) throw new Error('YouTube không trả về resumable upload URL.');

  const videoBuffer = await fs.readFile(videoPath);
  const uploadResponse = await fetch(uploadUrl, {
    method: 'PUT',
    headers: { 'content-type': contentType, 'content-length': String(videoBuffer.length) },
    body: new Uint8Array(videoBuffer),
  });
  const responseText = await uploadResponse.text();
  if (!uploadResponse.ok) throw new Error(`YouTube upload lỗi ${uploadResponse.status}: ${responseText.slice(0, 1500)}`);
  const result = JSON.parse(responseText) as YoutubeUploadResponse;
  if (!result.id) throw new Error(`YouTube không trả về video ID: ${responseText.slice(0, 1000)}`);
  if (result.status?.privacyStatus && result.status.privacyStatus !== 'public') {
    throw new Error(`YouTube upload thành công nhưng privacyStatus=${result.status.privacyStatus}, không phải public. Mở YouTube Studio để kiểm tra video ${result.id}.`);
  }
  console.log(`🌍 YouTube visibility: ${result.status?.privacyStatus || 'đã yêu cầu public'}`);
  return { id: result.id, url: `https://www.youtube.com/watch?v=${result.id}` };
}
