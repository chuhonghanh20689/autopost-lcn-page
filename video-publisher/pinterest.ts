import fs from 'node:fs/promises';
import { config } from './config';
import type { VideoMetadata } from './types';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const apiBase = () => config.pinterestEnv === 'sandbox'
  ? 'https://api-sandbox.pinterest.com/v5'
  : 'https://api.pinterest.com/v5';


function buildEtsyShareAndSaveUrl(rawUrl: string): string {
  const value = (rawUrl || '').trim();
  if (!value) return '';
  try {
    const parsed = new URL(value);
    const match = parsed.pathname.match(/\/listing\/(\d+)(?:\/([^/?#]+))?/i);
    if (!/etsy\.com$/i.test(parsed.hostname) || !match) return value;
    const listingId = match[1];
    const slug = match[2] || '';
    // Match the Share & Save format used by LCN Social Automation.
    return `https://lovecoatednail.etsy.com/listing/${listingId}${slug ? `/${slug}` : ''}`;
  } catch {
    return value;
  }
}

type TokenPayload = { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; message?: string };
let accessToken = '';
let refreshToken = '';
let expiresAt = 0;

function updateEnv(values: Record<string, string>) {
  const envPath = path.resolve(process.cwd(), '.env');
  let content = require('node:fs').existsSync(envPath) ? require('node:fs').readFileSync(envPath, 'utf8') : '';
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, 'm');
    if (re.test(content)) content = content.replace(re, () => line);
    else content += `${content.endsWith('\n') || !content ? '' : '\n'}${line}\n`;
  }
  require('node:fs').writeFileSync(envPath, content, 'utf8');
}

async function getToken(): Promise<string> {
  if (!accessToken) accessToken = config.pinterestAccessToken();
  if (!refreshToken) refreshToken = config.pinterestRefreshToken();
  if (!expiresAt) expiresAt = config.pinterestTokenExpiresAt;
  if (refreshToken && expiresAt && Date.now() >= expiresAt - 5 * 60_000) {
    const basic = Buffer.from(`${config.pinterestAppId()}:${config.pinterestAppSecret()}`).toString('base64');
    const response = await fetch(`${apiBase()}/oauth/token`, {
      method: 'POST', headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
      body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
    });
    const payload = await response.json() as TokenPayload;
    if (!response.ok || !payload.access_token) throw new Error(`Pinterest OAuth refresh lỗi ${response.status}: ${JSON.stringify(payload)}`);
    accessToken = payload.access_token;
    refreshToken = payload.refresh_token || refreshToken;
    expiresAt = Date.now() + Number(payload.expires_in || 0) * 1000;
    const values: Record<string, string> = { PINTEREST_ACCESS_TOKEN: accessToken, PINTEREST_REFRESH_TOKEN: refreshToken };
    if (payload.expires_in) values.PINTEREST_TOKEN_EXPIRES_AT = String(expiresAt);
    updateEnv(values);
    console.log('🔐 Pinterest access token đã được refresh và lưu vào .env.');
  }
  return accessToken;
}

async function pinterestRequest<T = any>(url: string, init: RequestInit = {}): Promise<T> {
  const token = await getToken();
  const response = await fetch(url.startsWith('http') ? url : `${apiBase()}${url}`, {
    ...init,
    headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(init.headers || {}) },
  });
  const raw = await response.text();
  let payload: any = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch { payload = { raw }; }
  if (!response.ok || payload.error) throw new Error(`Pinterest API ${response.status}: ${JSON.stringify(payload).slice(0, 1800)}`);
  return payload as T;
}

async function getVideoSectionId(boardId: string): Promise<string> {
  let bookmark = '';
  const seen = new Set<string>();
  do {
    const url = new URL(`${apiBase()}/boards/${encodeURIComponent(boardId)}/sections`);
    url.searchParams.set('page_size', '250');
    if (bookmark) url.searchParams.set('bookmark', bookmark);
    const result = await pinterestRequest<{ items?: Array<{ id: string; name: string }>; bookmark?: string }>(url.toString());
    const section = (result.items || []).find(x => x.name.trim().toLowerCase() === config.pinterestVideoSectionName.toLowerCase());
    if (section) return String(section.id);
    const next = result.bookmark || '';
    if (!next || seen.has(next)) break;
    seen.add(next); bookmark = next;
  } while (bookmark);
  throw new Error(`Không tìm thấy section "${config.pinterestVideoSectionName}" trong Pinterest board ${boardId}. Hãy tạo section Videos trong board LCN Products trước khi publish.`);
}

async function waitForMedia(mediaId: string): Promise<void> {
  // Pinterest video processing can take longer than the previous 150-second
  // limit. Poll at a conservative interval for up to 10 minutes before failing.
  const pollIntervalMs = 10_000;
  const maxAttempts = 60;
  let last = '';

  for (let i = 0; i < maxAttempts; i++) {
    const status = await pinterestRequest<{ status?: string }>(`/media/${encodeURIComponent(mediaId)}`);
    last = String(status.status || '');
    const normalized = last.toLowerCase();

    if (normalized === 'succeeded') return;
    if (['failed', 'expired'].includes(normalized)) {
      throw new Error(`Pinterest xử lý video thất bại: ${last}`);
    }

    if ((i + 1) % 6 === 0) {
      console.log(`⏳ Pinterest vẫn đang xử lý video (${last || 'unknown'}), đã chờ ${Math.round(((i + 1) * pollIntervalMs) / 1000)} giây...`);
    }
    if (i < maxAttempts - 1) await new Promise(resolve => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(`Pinterest media upload chưa hoàn tất sau ${Math.round((maxAttempts * pollIntervalMs) / 1000)} giây (status=${last}). Không tự tạo Pin để tránh trạng thái không rõ.`);
}

function signCloudinaryParams(params: Record<string, string>, apiSecret: string): string {
  const canonical = Object.keys(params).filter(key => params[key] !== '').sort()
    .map(key => `${key}=${params[key]}`).join('&');
  return createHash('sha1').update(canonical + apiSecret, 'utf8').digest('hex');
}

async function createPinterestCoverFromVideo(videoPath: string): Promise<string> {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'lcn-pinterest-cover-'));
  const framePath = path.join(tempDir, 'sharpest-frame.jpg');
  try {
    // Sample the opening 0.5–3.0 seconds at 5 fps. Sobel + signalstats gives
    // each sampled frame an edge-strength score; the highest score is used
    // as a practical sharpness proxy without adding a new Node dependency.
    const analysis = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'info', '-y', '-i', videoPath,
      '-vf', 'trim=start=0.5:duration=2.5,fps=5,format=gray,sobel,signalstats,metadata=mode=print',
      '-an', '-f', 'null', '-',
    ], { encoding: 'utf8', windowsHide: true, timeout: 90000 });

    if (analysis.error) {
      throw new Error(`Không chạy được FFmpeg để phân tích độ nét video: ${analysis.error.message}. Hãy kiểm tra FFmpeg đã có trong PATH.`);
    }
    if (analysis.status !== 0) {
      throw new Error(`FFmpeg không phân tích được độ nét video: ${(analysis.stderr || '').trim().slice(0, 1000)}`);
    }

    // metadata=mode=print writes frame metadata to FFmpeg stderr by default.
    // Parse stderr instead of passing a Windows temp-file path into filter syntax.
    const report = analysis.stderr || '';
    const candidates = [...report.matchAll(/frame:\d+\s+pts:\d+\s+pts_time:([0-9.]+)[\s\S]*?lavfi\.signalstats\.YAVG=([0-9.]+)/g)]
      .map(match => ({ time: Number(match[1]), score: Number(match[2]) }))
      .filter(item => Number.isFinite(item.time) && Number.isFinite(item.score));

    if (!candidates.length) {
      throw new Error('FFmpeg không trả về điểm độ nét cho các frame mẫu trong 3 giây đầu video.');
    }

    const best = candidates.reduce((current, item) => item.score > current.score ? item : current);
    const extraction = spawnSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y', '-i', videoPath,
      '-ss', best.time.toFixed(3), '-frames:v', '1', '-q:v', '1', framePath,
    ], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    if (extraction.error) {
      throw new Error(`Không chạy được FFmpeg để xuất frame Pinterest cover: ${extraction.error.message}`);
    }
    if (extraction.status !== 0) {
      throw new Error(`FFmpeg không xuất được frame nét nhất: ${(extraction.stderr || '').trim().slice(0, 1000)}`);
    }

    const frame = await fs.readFile(framePath);
    if (!frame.length) throw new Error('Frame nét nhất rỗng, không thể tạo Pinterest cover.');

    const apiKey = config.cloudinaryApiKey();
    const apiSecret = config.cloudinaryApiSecret();
    const hash = createHash('sha256').update(frame).digest('hex').slice(0, 32);
    const publicId = `lcn-pinterest-covers/${hash}`;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const params = { overwrite: 'true', public_id: publicId, timestamp };
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(frame)], { type: 'image/jpeg' }), 'sharpest-frame.jpg');
    form.append('api_key', apiKey);
    form.append('timestamp', timestamp);
    form.append('public_id', publicId);
    form.append('overwrite', 'true');
    form.append('signature', signCloudinaryParams(params, apiSecret));

    const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudinaryCloudName)}/image/upload`, {
      method: 'POST', body: form, signal: AbortSignal.timeout(60000),
    });
    const raw = await response.text();
    let result: any = {};
    try { result = raw ? JSON.parse(raw) : {}; } catch { result = { raw }; }
    if (!response.ok || !result.secure_url) {
      throw new Error(`Cloudinary upload Pinterest cover lỗi ${response.status}: ${result.error?.message || JSON.stringify(result).slice(0, 1200)}`);
    }
    console.log(`🖼️ Pinterest cover chọn frame nét nhất tại ${best.time.toFixed(2)}s (sharpness=${best.score.toFixed(2)}, đã so sánh ${candidates.length} frame).`);
    return String(result.secure_url);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function buildDescription(metadata: VideoMetadata): string {
  const clean = (v: string) => (v || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[<>]/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const truncate = (value: string, maxChars: number): string => {
    if (value.length <= maxChars) return value;
    if (maxChars <= 0) return '';
    const slice = Array.from(value).slice(0, maxChars).join('');
    const boundary = slice.lastIndexOf(' ');
    return (boundary >= Math.floor(maxChars * 0.65) ? slice.slice(0, boundary) : slice).trim();
  };

  // Pinterest's 800-character description limit is independent from the Pin link.
  // Keep the original metadata untouched for Facebook and YouTube; shorten only
  // the Pinterest-specific copy, preserving the CTA and as many hashtags as fit.
  const description = clean(metadata.description);
  const cta = clean(metadata.cta);
  const hashtags = [...new Set((metadata.hashtag || '').match(/#[\p{L}\p{N}_]+/gu) || [])];
  const fixedText = [cta, hashtags.join(' ')].filter(Boolean).join('\n\n');

  if (fixedText.length >= 800) {
    const safeCta = truncate(cta, 800);
    const remaining = Math.max(0, 800 - safeCta.length - (safeCta && hashtags.length ? 2 : 0));
    let tagText = '';
    for (const tag of hashtags) {
      const candidate = tagText ? `${tagText} ${tag}` : tag;
      if (candidate.length > remaining) break;
      tagText = candidate;
    }
    return [safeCta, tagText].filter(Boolean).join('\n\n').slice(0, 800);
  }

  const descriptionBudget = Math.max(0, 800 - fixedText.length - (description && fixedText ? 2 : 0));
  const shortenedDescription = truncate(description, descriptionBudget);
  const result = [shortenedDescription, cta, hashtags.join(' ')].filter(Boolean).join('\n\n');
  return result.slice(0, 800);
}

export async function uploadVideoToPinterest(videoPath: string, metadata: VideoMetadata, _youtubeVideoId: string): Promise<{ id: string; url: string }> {
  const boardId = config.pinterestBoardId();
  const sectionId = await getVideoSectionId(boardId);
  const stat = await fs.stat(videoPath);
  if (stat.size <= 0) throw new Error('Video file rỗng, Pinterest upload bị hủy.');

  // Pinterest requires a publicly fetchable cover_image_url for video Pins.
  // Generate that cover from the sharpest sampled frame of this exact MP4; never depend on YouTube thumbnails.
  const coverImageUrl = await createPinterestCoverFromVideo(videoPath);
  console.log('🖼️ Pinterest cover được tạo từ frame nét nhất trong 3 giây đầu video.');
  const registered = await pinterestRequest<{ media_id: string; upload_url: string; upload_parameters: Record<string, string> }>('/media', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ media_type: 'video' }),
  });
  if (!registered.media_id || !registered.upload_url || !registered.upload_parameters) throw new Error(`Pinterest không trả đủ thông tin đăng ký media: ${JSON.stringify(registered)}`);

  const form = new FormData();
  for (const [key, value] of Object.entries(registered.upload_parameters)) form.append(key, value);
  const bytes = await fs.readFile(videoPath);
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'video/mp4' }), path.basename(videoPath));
  const uploadResponse = await fetch(registered.upload_url, { method: 'POST', body: form });
  if (!uploadResponse.ok) throw new Error(`Pinterest media upload lỗi ${uploadResponse.status}: ${(await uploadResponse.text()).slice(0, 1200)}`);
  await waitForMedia(registered.media_id);

  const title = (metadata.title || '').replace(/[<>]/g, '').trim().slice(0, 100);
  if (!title) throw new Error('Pinterest Pin title trống.');
  const pin = await pinterestRequest<{ id?: string }>('/pins', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      board_id: boardId, board_section_id: sectionId, title, description: buildDescription(metadata),
      ...(metadata.url ? { link: buildEtsyShareAndSaveUrl(metadata.url) } : {}),
      media_source: { source_type: 'video_id', media_id: registered.media_id, cover_image_url: coverImageUrl },
    }),
  });
  if (!pin.id) throw new Error(`Pinterest tạo Pin nhưng không trả về ID: ${JSON.stringify(pin)}`);
  return { id: String(pin.id), url: `https://www.pinterest.com/pin/${pin.id}/` };
}
