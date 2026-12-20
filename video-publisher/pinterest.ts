import fs from 'node:fs/promises';
import { config } from './config';
import type { VideoMetadata } from './types';
import path from 'node:path';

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
  let last = '';
  for (let i = 0; i < 30; i++) {
    const status = await pinterestRequest<{ status?: string }>(`/media/${encodeURIComponent(mediaId)}`);
    last = String(status.status || '');
    if (last.toLowerCase() === 'succeeded') return;
    if (['failed', 'expired'].includes(last.toLowerCase())) throw new Error(`Pinterest xử lý video thất bại: ${last}`);
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  throw new Error(`Pinterest media upload chưa hoàn tất sau 150 giây (status=${last}). Không tự tạo Pin để tránh trạng thái không rõ.`);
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

export async function uploadVideoToPinterest(videoPath: string, metadata: VideoMetadata, youtubeVideoId: string): Promise<{ id: string; url: string }> {
  const boardId = config.pinterestBoardId();
  const sectionId = await getVideoSectionId(boardId);
  const stat = await fs.stat(videoPath);
  if (stat.size <= 0) throw new Error('Video file rỗng, Pinterest upload bị hủy.');

  // Pinterest requires a publicly fetchable cover image URL for video Pins.
  // Use the public YouTube thumbnail for the same video after YouTube has published it.
  const coverImageUrl = `https://i.ytimg.com/vi/${encodeURIComponent(youtubeVideoId)}/hqdefault.jpg`;
  let coverReady = false;
  for (let attempt = 0; attempt < 12; attempt++) {
    try {
      const coverResponse = await fetch(coverImageUrl, { method: 'GET' });
      if (coverResponse.ok && (coverResponse.headers.get('content-type') || '').startsWith('image/')) { coverReady = true; break; }
    } catch { /* YouTube thumbnail may take a moment to become public. */ }
    await new Promise(resolve => setTimeout(resolve, 5000));
  }
  if (!coverReady) throw new Error(`YouTube thumbnail chưa sẵn sàng để Pinterest dùng làm cover: ${coverImageUrl}`);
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
