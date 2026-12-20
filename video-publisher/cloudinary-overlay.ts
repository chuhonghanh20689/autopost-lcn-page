import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { config } from './config';

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function buildLabelSvg(text: string): string {
  const fontSize = config.cloudinaryOverlayFontSize;
  const font = escapeXml(config.cloudinaryOverlayFont);
  const numberFont = escapeXml(config.cloudinaryOverlayNumberFont);
  const color = `#${config.cloudinaryOverlayTextColor}`;
  const background = `#${config.cloudinaryOverlayBackgroundColor}`;
  const opacity = (config.cloudinaryOverlayBackgroundOpacity / 100).toFixed(3);
  const weight = config.cloudinaryOverlayBold ? 'bold' : 'normal';

  // Keep all characters in one continuous SVG text flow. Only the font family
  // changes for digits: Times New Roman supplies lining figures, while sharing
  // the exact same font size and alphabetic baseline as the Georgia text.
  // No x/y/dy is set on tspans, so runs cannot jump back or overlap.
  const runs = text.match(/\d+|\D+/g) || [text];
  const inlineText = runs.map(run => {
    const safeRun = escapeXml(run);
    if (/^\d+$/.test(run)) {
      return `<tspan font-family="${numberFont}" font-size="${fontSize}px" font-weight="${weight}" font-variant="lining-nums">${safeRun}</tspan>`;
    }
    return `<tspan font-family="${font}" font-size="${fontSize}px" font-weight="${weight}">${safeRun}</tspan>`;
  }).join('');

  const glyphWidth: Record<string, number> = {
    ' ': 0.26, '!': 0.33, '"': 0.40, '#': 0.58, '$': 0.56, '%': 0.90, '&': 0.78,
    "'": 0.22, '(': 0.34, ')': 0.34, '*': 0.42, '+': 0.58, ',': 0.25, '-': 0.34,
    '.': 0.25, '/': 0.34, ':': 0.29, ';': 0.29, '<': 0.58, '=': 0.58, '>': 0.58,
    '?': 0.47, '@': 0.95, '[': 0.34, '\\': 0.34, ']': 0.34, '^': 0.58, '_': 0.50,
    '`': 0.30, '|': 0.28,
  };
  const textWidth = Math.ceil([...text].reduce((sum, char) => {
    const width = glyphWidth[char] ?? (/\d/.test(char) ? 0.56 : /[A-Z]/.test(char) ? 0.64 : 0.51);
    return sum + width * fontSize;
  }, 0));
  const padX = Math.ceil(textWidth * (config.cloudinaryOverlayPadding / 100));
  const topPad = 10;
  const bottomPad = 10;
  const width = textWidth + padX * 2;
  const height = Math.ceil(fontSize * 1.15) + topPad + bottomPad;
  const baseline = topPad + Math.ceil(fontSize * 0.90);

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" rx="${config.cloudinaryOverlayCornerRadius}" ry="${config.cloudinaryOverlayCornerRadius}" fill="${background}" fill-opacity="${opacity}"/>`,
    `<text x="${width / 2}" y="${baseline}" text-anchor="middle" fill="${color}" font-size="${fontSize}px" font-weight="${weight}" font-kerning="normal" dominant-baseline="alphabetic">${inlineText}</text>`,
    '</svg>',
  ].join('');
}

function signUploadParams(params: Record<string, string>, apiSecret: string): string {
  const canonical = Object.keys(params).filter(key => params[key] !== '').sort()
    .map(key => `${key}=${params[key]}`).join('&');
  return createHash('sha1').update(canonical + apiSecret, 'utf8').digest('hex');
}

async function uploadSvgOverlay(svg: string): Promise<string> {
  const apiKey = config.cloudinaryApiKey();
  const apiSecret = config.cloudinaryApiSecret();
  const key = createHash('sha256').update(svg).digest('hex').slice(0, 32);
  const publicId = `lcn-video-overlays/labels/${key}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const params = { public_id: publicId, timestamp, overwrite: 'true' };
  const form = new FormData();
  form.append('file', new Blob([svg], { type: 'image/svg+xml' }), `${key}.svg`);
  form.append('api_key', apiKey);
  form.append('timestamp', timestamp);
  form.append('public_id', publicId);
  form.append('overwrite', 'true');
  form.append('signature', signUploadParams(params, apiSecret));
  const response = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudinaryCloudName)}/image/upload`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(60000),
  });
  const raw = await response.text();
  let result: any = {};
  try { result = raw ? JSON.parse(raw) : {}; } catch { result = { raw }; }
  if (!response.ok || !result.public_id) {
    throw new Error(`Cloudinary label upload failed (${response.status}): ${result.error?.message || JSON.stringify(result)}`);
  }
  return String(result.public_id);
}

function validateOverlayConfig(): void {
  if (!/^[A-Za-z0-9_-]+$/.test(config.cloudinaryCloudName)) throw new Error('CLOUDINARY_CLOUD_NAME contains unsupported characters.');
  if (!/^[0-9A-F]{6}$/.test(config.cloudinaryOverlayTextColor) ||
      !/^[0-9A-F]{6}$/.test(config.cloudinaryOverlayBackgroundColor)) {
    throw new Error('Cloudinary overlay colors must be six-digit hex values, e.g. 82434A or F8F1E8.');
  }
  if (config.cloudinaryOverlayFontSize < 8 || config.cloudinaryOverlayFontSize > 160) throw new Error('CLOUDINARY_TEXT_FONT_SIZE must be 8-160.');
  if (config.cloudinaryOverlayBackgroundOpacity < 0 || config.cloudinaryOverlayBackgroundOpacity > 100) throw new Error('CLOUDINARY_TEXT_BACKGROUND_OPACITY must be 0-100.');
  if (config.cloudinaryOverlayPadding < 0 || config.cloudinaryOverlayPadding > 100) throw new Error('CLOUDINARY_TEXT_PADDING must be 0-100.');
  if (config.cloudinaryOverlayCornerRadius < 0 || config.cloudinaryOverlayCornerRadius > 100) throw new Error('CLOUDINARY_TEXT_CORNER_RADIUS must be 0-100.');
}

export async function prepareVideoWithCloudinaryOverlay(sourcePath: string): Promise<string> {
  const top = config.cloudinaryOverlayTopText.trim();
  const bottom = config.cloudinaryOverlayBottomText.trim();
  if (!config.cloudinaryOverlayEnabled || (!top && !bottom)) {
    console.log('ℹ️ Cloudinary text overlay is disabled or has no text; using original video.');
    return sourcePath;
  }
  validateOverlayConfig();
  const stat = await fs.stat(sourcePath);
  if (!stat.size) throw new Error('Video source is empty; Cloudinary overlay cancelled.');
  const apiKey = config.cloudinaryApiKey();
  const apiSecret = config.cloudinaryApiSecret();

  const layers: string[] = [];
  if (top) {
    const publicId = await uploadSvgOverlay(buildLabelSvg(top));
    layers.push(`l_${publicId.replace(/\//g, ':')}/fl_layer_apply,g_north,y_${config.cloudinaryOverlayTopOffset}`);
  }
  if (bottom) {
    const publicId = await uploadSvgOverlay(buildLabelSvg(bottom));
    layers.push(`l_${publicId.replace(/\//g, ':')}/fl_layer_apply,g_south,y_${config.cloudinaryOverlayBottomOffset}`);
  }
  const transformation = [...layers, 'f_mp4'].join('/');
  const fileBytes = await fs.readFile(sourcePath);
  const key = createHash('sha256').update(fileBytes).update('\n').update(transformation).digest('hex').slice(0, 32);
  const publicId = `lcn-video-overlays/${key}`;
  const timestamp = String(Math.floor(Date.now() / 1000));
  const params = { eager: transformation, public_id: publicId, timestamp, overwrite: 'true' };

  const form = new FormData();
  const bytes = new Uint8Array(fileBytes.byteLength);
  bytes.set(fileBytes);
  form.append('file', new Blob([bytes.buffer], { type: 'video/mp4' }), `${key}.mp4`);
  form.append('api_key', apiKey);
  form.append('timestamp', timestamp);
  form.append('public_id', publicId);
  form.append('overwrite', 'true');
  form.append('eager', transformation);
  form.append('signature', signUploadParams(params, apiSecret));

  console.log('🎨 Đang tạo video có hai dòng text bằng Cloudinary...');
  const upload = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(config.cloudinaryCloudName)}/video/upload`, {
    method: 'POST', body: form, signal: AbortSignal.timeout(180000),
  });
  const raw = await upload.text();
  let result: any = {};
  try { result = raw ? JSON.parse(raw) : {}; } catch { result = { raw }; }
  if (!upload.ok || !result.public_id) {
    throw new Error(`Cloudinary video upload failed (${upload.status}): ${result.error?.message || JSON.stringify(result)}`);
  }
  const transformedUrl = String(result.eager?.[0]?.secure_url || '');
  if (!transformedUrl) throw new Error('Cloudinary uploaded video but returned no eager transformed video URL.');

  const verify = await fetch(transformedUrl, {
    headers: { accept: 'video/mp4,video/*,*/*;q=0.8', 'user-agent': 'Mozilla/5.0 LoveCoatedNailVideoPublisher/1.0' },
    signal: AbortSignal.timeout(180000),
  });
  if (!verify.ok) throw new Error(`Cloudinary transformed video is not publicly fetchable (${verify.status}).`);
  const contentType = (verify.headers.get('content-type') || '').toLowerCase();
  if (contentType && !contentType.includes('video') && !contentType.includes('octet-stream')) {
    throw new Error(`Cloudinary transformed URL returned unexpected content type: ${contentType}`);
  }
  const outputBytes = Buffer.from(await verify.arrayBuffer());
  if (!outputBytes.length) throw new Error('Cloudinary transformed video download is empty.');
  const outputPath = path.join(path.dirname(sourcePath), `${path.basename(sourcePath, path.extname(sourcePath))}_cloudinary-overlay.mp4`);
  await fs.writeFile(outputPath, outputBytes);
  console.log(`✅ Cloudinary overlay video ready (${outputBytes.length} bytes).`);
  return outputPath;
}
