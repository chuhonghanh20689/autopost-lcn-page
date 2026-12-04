import type { VideoMetadata } from './types';
import { config } from './config';

function clean(value: string): string { return value.replace(/\r/g, '').trim(); }
function uniqueHashtags(raw: string): string[] {
  const matches = clean(raw).match(/#[\p{L}\p{N}_]+/gu) || [];
  return [...new Set(matches)];
}

function removeUrls(value: string): string {
  return value
    .replace(/https?:\/\/[^\s<>]+/gi, '')
    .replace(/www\.[^\s<>]+/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildYoutubeTitle(metadata: VideoMetadata): string {
  const title = clean(metadata.title).replace(/[<>]/g, '').slice(0, config.maxYoutubeTitleChars).trim();
  if (!title) throw new Error('YouTube title trống sau khi chuẩn hóa.');
  return title;
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(value, 'utf8') <= maxBytes) return value;

  // Iterate by Unicode code point so Vietnamese characters and emoji are never split.
  let result = '';
  let usedBytes = 0;
  for (const character of value) {
    const characterBytes = Buffer.byteLength(character, 'utf8');
    if (usedBytes + characterBytes > maxBytes) break;
    result += character;
    usedBytes += characterBytes;
  }
  return result.trimEnd();
}

export function buildYoutubeDescription(metadata: VideoMetadata): string {
  const url = clean(metadata.url).replace(/[<>]/g, '');
  const description = removeUrls(clean(metadata.description).replace(/[<>]/g, ''));
  const cta = clean(metadata.cta).replace(/[<>]/g, '');
  const hashtags = uniqueHashtags(metadata.hashtag).join(' ');
  const limit = config.maxYoutubeDescriptionBytes;

  // Keep the Etsy URL, CTA and hashtags intact; shorten only the long description.
  const fixedParts = [url, cta, hashtags].filter(Boolean);
  const fixedText = fixedParts.join('\n\n');
  const descriptionSeparator = description && fixedText ? '\n\n' : '';
  const fixedBytes = Buffer.byteLength(fixedText + descriptionSeparator, 'utf8');

  if (fixedBytes > limit) {
    throw new Error(
      `Link Etsy, CTA và hashtag đã vượt giới hạn mô tả YouTube (${fixedBytes} byte / ${limit} byte). Hãy rút gọn CTA hoặc hashtag trong Google Sheet.`
    );
  }

  const descriptionBudget = limit - fixedBytes;
  const shortenedDescription = truncateUtf8(description, descriptionBudget);
  const parts = [url, shortenedDescription, cta, hashtags].filter(Boolean);
  const result = parts.join('\n\n');

  // Safety check: this should never fail after the byte-aware truncation above.
  if (Buffer.byteLength(result, 'utf8') > limit) {
    throw new Error('Không thể tạo mô tả YouTube trong giới hạn byte đã cấu hình.');
  }
  return result;
}

export function buildFacebookCaption(metadata: VideoMetadata): string {
  const description = removeUrls(clean(metadata.description));
  const parts = [clean(metadata.url), description, clean(metadata.cta), uniqueHashtags(metadata.hashtag).join(' ')].filter(Boolean);
  const result = parts.join('\n\n');
  if (result.length > config.maxFacebookCaptionChars) {
    throw new Error(`Facebook caption dài ${result.length} ký tự, vượt ngưỡng cấu hình ${config.maxFacebookCaptionChars}. Hãy rút gọn metadata hoặc điều chỉnh FB_MAX_CAPTION_CHARS.`);
  }
  return result;
}
