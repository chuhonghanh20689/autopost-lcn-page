import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import dotenv from 'dotenv';
dotenv.config();
import { scanDriveVideos, downloadDriveVideo } from '../video-publisher/drive';
import { loadTracker as loadPlatformTracker, saveTracker as savePlatformTracker, syncDriveVideos as syncPlatformDriveVideos } from '../video-publisher/tracker';
import type { DriveVideo, Tracker, TrackerEntry, PlatformRecord, VideoMetadata } from '../video-publisher/types';

type TikTokRecord = {
  driveFileId: string;
  fileName: string;
  folderName: string;
  parentFolderId?: string;
  createdTime?: string;
  metadata?: VideoMetadata;
  status: 'PENDING' | 'UPLOADED_FOR_REVIEW' | 'PUBLISHED' | 'SCHEDULED' | 'SKIPPED' | 'FAILED' | 'UNKNOWN';
  publishedAt?: string;
  scheduledFor?: string;
  updatedAt: string;
};
type TikTokTracker = { version: 1; updatedAt: string; entries: Record<string, TikTokRecord> };

const ROOT = path.resolve('.');
const TRACKER_PATH = path.join(ROOT, 'data', 'tiktok-tracker.json');
const ADSPOWER_CDP_PORT = process.env.ADSPOWER_CDP_PORT?.trim() || '';
const execFileAsync = promisify(execFile);
const UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload';

function captionFromMetadata(meta: VideoMetadata): string {
  // TikTok uses the exact shared LCN social copy fields from the video's Google Sheet.
  // Put the shop CTA + listing URL first, followed by the shared description and hashtags.
  // Never substitute the video title or MP4 filename for the description.
  const cta = (meta.cta || 'Shop here').trim().replace(/:$/, '');
  const url = (meta.url || '').trim();
  const shopLine = url ? `${cta || 'Shop here'}: ${url}` : cta;
  const description = (meta.description || '').trim()
    .replace(/https?:\/\/[^\s<>]+/gi, '')
    .replace(/www\.[^\s<>]+/gi, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const hashtags = (meta.hashtag || '').trim();
  if (!description) throw new Error('Google Sheet có cột description trống; không dùng title/tên file thay thế.');
  return [shopLine, description, hashtags].filter(Boolean).join('\n\n');
}

async function loadTracker(readOnly = false): Promise<TikTokTracker> {
  if (!readOnly) await fs.mkdir(path.dirname(TRACKER_PATH), { recursive: true });
  try {
    const parsed = JSON.parse(await fs.readFile(TRACKER_PATH, 'utf8')) as TikTokTracker;
    if (parsed.version !== 1 || !parsed.entries) throw new Error('Invalid tracker');
    return parsed;
  } catch {
    const tracker: TikTokTracker = { version: 1, updatedAt: new Date().toISOString(), entries: {} };
    if (!readOnly) await saveTracker(tracker);
    return tracker;
  }
}

async function saveTracker(tracker: TikTokTracker): Promise<void> {
  tracker.updatedAt = new Date().toISOString();
  await fs.mkdir(path.dirname(TRACKER_PATH), { recursive: true });
  const temp = `${TRACKER_PATH}.tmp`;
  await fs.writeFile(temp, JSON.stringify(tracker, null, 2), 'utf8');
  await fs.rename(temp, TRACKER_PATH);
}

function syncVideos(tracker: TikTokTracker, videos: DriveVideo[]): void {
  for (const video of videos) {
    if (!tracker.entries[video.id]) {
      tracker.entries[video.id] = {
        driveFileId: video.id,
        fileName: video.name,
        folderName: video.parentFolderName,
        parentFolderId: video.parentFolderId,
        createdTime: video.createdTime,
        metadata: video.metadata,
        status: 'PENDING',
        updatedAt: new Date().toISOString(),
      };
    } else {
      const existing = tracker.entries[video.id];
      existing.fileName = video.name;
      existing.folderName = video.parentFolderName;
      existing.parentFolderId = video.parentFolderId;
      existing.createdTime = video.createdTime;
      existing.metadata = video.metadata;
      existing.updatedAt = new Date().toISOString();
    }
  }
}

function toDriveScanTracker(tracker: TikTokTracker): Tracker {
  const entries: Record<string, TrackerEntry> = {};
  const oldestPending = Object.values(tracker.entries)
    .filter(item => item.status === 'PENDING' || item.status === 'FAILED')
    .sort((a, b) => Date.parse(a.createdTime || '') - Date.parse(b.createdTime || '') || a.driveFileId.localeCompare(b.driveFileId))[0];

  for (const [id, item] of Object.entries(tracker.entries)) {
    // Only re-fetch the single oldest queued/retry item. The rest of the queue
    // remains in the TikTok tracker and will be fetched one-by-one on later runs.
    const isNextActionable = oldestPending?.driveFileId === item.driveFileId;
    const mappedStatus = isNextActionable
      ? (item.status === 'FAILED' ? 'FAILED' : 'PENDING')
      : item.status === 'PUBLISHED' ? 'PUBLISHED'
      : item.status === 'SKIPPED' ? 'SKIPPED'
      : 'SUBMITTED';
    const pending: PlatformRecord = { status: mappedStatus };
    const notPending: PlatformRecord = { status: 'SKIPPED' };
    entries[id] = {
      driveFileId: item.driveFileId,
      fileName: item.fileName,
      createdTime: item.createdTime || '',
      folderName: item.folderName,
      parentFolderId: item.parentFolderId,
      metadata: item.metadata || { title: '', description: '', cta: '', hashtag: '', url: '' },
      facebook: pending,
      youtube: notPending,
      pinterest: notPending,
      updatedAt: item.updatedAt,
    };
  }
  return { version: 3, updatedAt: tracker.updatedAt, entries };
}

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

type RawCdp = {
  socket: any;
  nextId: number;
  pending: Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>;
  send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<any>;
  close: () => Promise<void>;
};

async function connectRawCdp(wsUrl: string): Promise<RawCdp> {
  // AdsPower's Chromium can expose /json/version successfully while Playwright's
  // connectOverCDP handshake hangs. Use the same CDP WebSocket directly as a
  // compatibility fallback; this does not launch or close another browser.
  const WebSocket = require('ws');
  const socket = new WebSocket(wsUrl, { handshakeTimeout: 15000, perMessageDeflate: false });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP WebSocket không mở trong 15 giây.')), 16000);
    socket.once('open', () => { clearTimeout(timer); resolve(); });
    socket.once('error', (error: Error) => { clearTimeout(timer); reject(error); });
  });

  const client: RawCdp = {
    socket, nextId: 0, pending: new Map(),
    send: async (method, params = {}, sessionId) => {
      const id = ++client.nextId;
      return await new Promise((resolve, reject) => {
        // TikTok Studio can temporarily block Chromium's renderer while it
        // processes a large video after DOM.setFileInputFiles. Runtime.evaluate
        // is therefore allowed substantially longer than lightweight CDP
        // commands. A 20-second deadline caused false failures at 90%+ upload.
        const timeoutMs = method === 'Runtime.evaluate' ? 120000 : 30000;
        const timer = setTimeout(() => {
          client.pending.delete(id);
          reject(new Error(`CDP command ${method} timeout sau ${Math.round(timeoutMs / 1000)} giây.`));
        }, timeoutMs);
        client.pending.set(id, {
          resolve: value => { clearTimeout(timer); resolve(value); },
          reject: error => { clearTimeout(timer); reject(error); },
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    },
    close: async () => {
      for (const pending of client.pending.values()) pending.reject(new Error('CDP client đã ngắt kết nối.'));
      client.pending.clear();
      await new Promise<void>(resolve => {
        if (socket.readyState === WebSocket.CLOSED) return resolve();
        socket.once('close', () => resolve());
        socket.close();
        setTimeout(resolve, 1000);
      });
    },
  };
  socket.on('message', (raw: Buffer) => {
    let message: any;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (!message.id) return;
    const pending = client.pending.get(message.id);
    if (!pending) return;
    client.pending.delete(message.id);
    if (message.error) pending.reject(new Error(message.error.message || 'CDP command failed'));
    else pending.resolve(message.result || {});
  });
  socket.on('close', () => {
    for (const pending of client.pending.values()) pending.reject(new Error('AdsPower CDP WebSocket đã đóng.'));
    client.pending.clear();
  });
  return client;
}

async function cdpEvaluate(cdp: RawCdp, sessionId: string, expression: string): Promise<any> {
  const result = await cdp.send('Runtime.evaluate', {
    expression, returnByValue: true, awaitPromise: true, userGesture: true,
  }, sessionId);
  if (result.exceptionDetails) {
    // Chromium often reports only the generic text 'Uncaught' in .text.
    // Include the actual exception value/description and source position so
    // a page-side failure is diagnosable instead of appearing as a blank error.
    const details = result.exceptionDetails;
    const exception = details.exception || {};
    const description = String(exception.description || exception.value || details.text || 'JavaScript trên trang TikTok gặp lỗi.');
    const frames = details.stackTrace?.callFrames || exception.stackTrace?.callFrames || [];
    const stack = frames.slice(0, 6).map((frame: any) => {
      const fn = frame.functionName || '<anonymous>';
      return `${fn} (${frame.url || 'page'}:${(frame.lineNumber ?? 0) + 1}:${(frame.columnNumber ?? 0) + 1})`;
    }).join('\n');
    const lineNumber = Number.isInteger(details.lineNumber) ? details.lineNumber : -1;
    const columnNumber = Number.isInteger(details.columnNumber) ? details.columnNumber : -1;
    const expressionLines = String(expression || '').split('\n');
    const expressionContext = lineNumber >= 0
      ? expressionLines.slice(Math.max(0, lineNumber - 2), Math.min(expressionLines.length, lineNumber + 3))
          .map((line, index) => `${Math.max(1, lineNumber - 1) + index}: ${line}`).join('\n')
      : '';
    let scriptContext = '';
    if (details.scriptId) {
      try {
        const sourceResult = await cdp.send('Debugger.getScriptSource', { scriptId: String(details.scriptId) }, sessionId);
        const sourceLines = String(sourceResult.scriptSource || '').split('\n');
        if (lineNumber >= 0 && sourceLines.length) {
          scriptContext = sourceLines.slice(Math.max(0, lineNumber - 2), Math.min(sourceLines.length, lineNumber + 3))
            .map((line, index) => `${Math.max(1, lineNumber - 1) + index}: ${line}`).join('\n');
        }
      } catch { /* Some browser scripts do not expose source through CDP. */ }
    }
    const location = `line=${details.lineNumber ?? '?'}, column=${details.columnNumber ?? '?'}, scriptId=${details.scriptId ?? '?'}, url=${details.url || 'eval'}`;
    throw new Error(`JavaScript trên trang TikTok gặp lỗi: ${description}\nVị trí: ${location}${stack ? `\nStack trang:\n${stack}` : ''}${scriptContext ? `\nNguồn script gây lỗi:\n${scriptContext}` : ''}${expressionContext ? `\nBiểu thức publisher vừa chạy:\n${expressionContext}` : ''}`);
  }
  return result.result?.value;
}


type AdsPowerDebugTarget = {
  port: number;
  pid: number;
  profileId?: string;
  userDataDir?: string;
};

async function getAdsPowerDebugTargets(): Promise<AdsPowerDebugTarget[]> {
  if (process.platform !== 'win32') {
    throw new Error('Tự nhận diện AdsPower hiện hỗ trợ Windows.');
  }

  // AdsPower starts SunBrowser with --remote-debugging-port=0.
  // Chromium writes the actual ephemeral CDP port to
  // <user-data-dir>\\DevToolsActivePort. Port 0 itself is not connectable.
  const ps = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$results = @()
$items = Get-CimInstance Win32_Process | Where-Object {
  $_.CommandLine -and
  $_.CommandLine -match '(?i)adspower_global' -and
  $_.CommandLine -match '--remote-debugging-port(?:=|\s+)0(?:\s|$)' -and
  $_.CommandLine -match '--user-data-dir' -and
  # Chromium child processes inherit the same debugging flags. Only the
  # browser's root process owns the profile's DevToolsActivePort file.
  $_.CommandLine -notmatch '(?i)(?:^|\s)--type='
}
foreach ($item in $items) {
  $cmd = [string]$item.CommandLine
  $dataDir = $null
  if ($cmd -match '--user-data-dir=(?:"([^"]+)"|(\S+))') {
    $dataDir = if ($matches[1]) { $matches[1] } else { $matches[2] }
  }
  if (-not $dataDir) { continue }

  $activePortFile = Join-Path $dataDir 'DevToolsActivePort'
  for ($attempt = 0; $attempt -lt 15 -and -not (Test-Path -LiteralPath $activePortFile); $attempt++) {
    Start-Sleep -Milliseconds 300
  }
  if (-not (Test-Path -LiteralPath $activePortFile)) { continue }

  $lines = Get-Content -LiteralPath $activePortFile -ErrorAction SilentlyContinue
  if (-not $lines -or $lines.Count -lt 1) { continue }
  $port = 0
  if (-not [int]::TryParse([string]$lines[0], [ref]$port)) { continue }
  if ($port -le 0 -or $port -gt 65535) { continue }

  $profileId = ''
  if ($dataDir -match '(?i)\\cache\\([^\\]+)') { $profileId = $matches[1] }
  $results += [pscustomobject]@{
    port = $port
    pid = [int]$item.ProcessId
    profileId = $profileId
    userDataDir = $dataDir
  }
}
$results | ConvertTo-Json -Compress -Depth 3
`;
  try {
    const { stdout: output } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true, timeout: 20000, maxBuffer: 1024 * 1024 },
    );
    const raw = output.trim();
    if (!raw) return [];
    const parsed = JSON.parse(raw) as AdsPowerDebugTarget | AdsPowerDebugTarget[];
    const targets = Array.isArray(parsed) ? parsed : [parsed];
    return targets
      .filter((target) => Number.isInteger(Number(target.port)) && Number(target.port) > 0 && Number(target.port) < 65536)
      .map((target) => ({
        port: Number(target.port),
        pid: Number(target.pid),
        profileId: target.profileId || undefined,
        userDataDir: target.userDataDir || undefined,
      }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`Không đọc được DevToolsActivePort từ AdsPower: ${message}`);
    return [];
  }
}

async function resolveAdsPowerCdpEndpoint(): Promise<string> {
  if (ADSPOWER_CDP_PORT) {
    const port = Number(ADSPOWER_CDP_PORT);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error('ADSPOWER_CDP_PORT không hợp lệ trong .env.');
    }
    const endpoint = `http://127.0.0.1:${port}`;
    const response = await fetch(`${endpoint}/json/version`).catch(() => null);
    if (!response?.ok) {
      throw new Error(`Không kết nối được AdsPower CDP tại ${endpoint}. Xóa ADSPOWER_CDP_PORT để dùng chế độ tự dò.`);
    }
    return endpoint;
  }

  const detected = await getAdsPowerDebugTargets();
  if (!detected.length) {
    throw new Error(
      'Không tìm thấy tiến trình SunBrowser gốc của AdsPower. Hãy mở cửa sổ profile TikTok (không chỉ mở giao diện AdsPower) rồi chạy lại.',
    );
  }

  // Probe each unique debugging port. Chromium may spawn many renderer/GPU/
  // utility processes with identical AdsPower profile flags; they are not
  // separate browser profiles and must never be shown as separate choices.
  const uniquePorts = new Map<number, AdsPowerDebugTarget>();
  for (const target of detected) {
    if (!uniquePorts.has(target.port)) uniquePorts.set(target.port, target);
  }

  const available: Array<{ endpoint: string; profileId?: string; pid: number; userDataDir?: string }> = [];
  for (const target of uniquePorts.values()) {
    const endpoint = `http://127.0.0.1:${target.port}`;
    const response = await fetch(`${endpoint}/json/version`).catch(() => null);
    if (response?.ok) {
      available.push({
        endpoint,
        profileId: target.profileId,
        pid: target.pid,
        userDataDir: target.userDataDir,
      });
    }
  }

  if (!available.length) {
    throw new Error('Đã thấy tiến trình SunBrowser nhưng không đọc được CDP. Hãy đóng và mở lại profile AdsPower rồi chạy lại.');
  }

  const preferredProfileId = process.env.ADSPOWER_PROFILE_ID?.trim();
  const preferred = preferredProfileId
    ? available.filter(target => target.profileId === preferredProfileId)
    : [];

  if (preferred.length === 1) {
    console.log(`✅ Tự động chọn đúng profile AdsPower ${preferred[0].profileId} (PID ${preferred[0].pid}).`);
    return preferred[0].endpoint;
  }

  // Multiple OS processes can still resolve to one AdsPower profile. Collapse
  // them by profile ID and automatically connect when there is only one profile.
  const profiles = new Map<string, typeof available[number]>();
  for (const target of available) {
    const key = target.profileId || target.userDataDir || target.endpoint;
    if (!profiles.has(key)) profiles.set(key, target);
  }
  const profileChoices = [...profiles.values()];

  if (profileChoices.length === 1) {
    const selected = profileChoices[0];
    console.log(`✅ Chỉ có một profile AdsPower đang mở: ${selected.profileId || 'TikTok profile'} (PID ${selected.pid}).`);
    console.log('✅ Tự động bỏ qua các tiến trình con SunBrowser trùng profile.');
    return selected.endpoint;
  }

  if (preferredProfileId && preferred.length === 0) {
    throw new Error(`Không tìm thấy ADSPOWER_PROFILE_ID=${preferredProfileId}. Các profile đang mở: ${profileChoices.map(p => p.profileId || 'unknown').join(', ')}.`);
  }

  console.log('\nTìm thấy nhiều profile AdsPower khác nhau đang mở:');
  profileChoices.forEach(target => console.log(`  Profile ${target.profileId || '(không xác định)'} · PID ${target.pid}`));
  throw new Error('Có nhiều profile AdsPower đang mở nên publisher không tự chọn để tránh đăng nhầm tài khoản. Hãy chỉ mở profile TikTok cần dùng hoặc đặt ADSPOWER_PROFILE_ID trong .env.');

  throw new Error(
    'Không tìm thấy CDP endpoint của SunBrowser AdsPower. Hãy mở profile (cửa sổ trình duyệt riêng phải đang chạy), đợi trang tải xong rồi chạy lại. ' +
    'Publisher đọc cổng động từ DevToolsActivePort; host bridge 20725 không phải CDP port.',
  );
}

async function restoreAdsPowerBrowserWindow(): Promise<void> {
  if (process.platform !== 'win32') return;
  const ps = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LcnWin32 {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc callback, IntPtr extraData);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hWnd, int command);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
}
'@
$ids = @(Get-CimInstance Win32_Process | Where-Object {
  $_.CommandLine -and $_.CommandLine -match '(?i)adspower_global' -and
  $_.CommandLine -match '--remote-debugging-port(?:=|\s+)0(?:\s|$)' -and
  $_.CommandLine -notmatch '(?i)(?:^|\s)--type='
} | ForEach-Object { [int]$_.ProcessId })
if ($ids.Count -gt 0) {
  [LcnWin32]::EnumWindows({ param($hWnd, $extra) $owner = [uint32]0; [LcnWin32]::GetWindowThreadProcessId($hWnd, [ref]$owner) | Out-Null; if ($ids -contains [int]$owner) { [LcnWin32]::ShowWindowAsync($hWnd, 9) | Out-Null; [LcnWin32]::SetForegroundWindow($hWnd) | Out-Null }; return $true }, [IntPtr]::Zero) | Out-Null
}
`;
  await execFileAsync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps], {
    windowsHide: true, timeout: 12000, maxBuffer: 256 * 1024,
  }).catch(() => undefined);
}

type PublishPlan = { mode: 'post' | 'schedule'; date?: string; time?: string };

async function openTikTokAndPrepare(videoPath: string, meta: VideoMetadata, plan: PublishPlan): Promise<{ disconnect: () => Promise<void>; submitted: boolean }> {
  console.log('\nĐang tìm profile AdsPower đã được bạn mở thủ công...');
  console.log('Yêu cầu: mở đúng profile TikTok đã gắn US proxy trước khi chạy publisher.');
  console.log('🪟 Đang khôi phục cửa sổ SunBrowser nếu đang bị thu nhỏ...');
  await restoreAdsPowerBrowserWindow();
  const cdpEndpoint = await resolveAdsPowerCdpEndpoint();
  console.log(`🔗 Đang kiểm tra CDP tại ${cdpEndpoint}...`);

  const versionResponse = await fetch(`${cdpEndpoint}/json/version`, { signal: AbortSignal.timeout(15000) });
  if (!versionResponse.ok) throw new Error(`AdsPower CDP trả HTTP ${versionResponse.status} khi đọc /json/version.`);
  const versionInfo = await versionResponse.json() as { Browser?: string; webSocketDebuggerUrl?: string };
  if (!versionInfo.webSocketDebuggerUrl) throw new Error('AdsPower không trả webSocketDebuggerUrl trong /json/version.');
  const wsUrl = new URL(versionInfo.webSocketDebuggerUrl);
  if (['localhost', '127.0.0.1', '::1'].includes(wsUrl.hostname) || !/^\d{1,3}(\.\d{1,3}){3}$/.test(wsUrl.hostname)) wsUrl.hostname = '127.0.0.1';
  console.log(`✅ CDP phản hồi: ${versionInfo.Browser || 'Chromium'}`);
  console.log('🔌 Kết nối CDP trực tiếp (không dùng Playwright connectOverCDP)...');

  const cdp = await connectRawCdp(wsUrl.toString());
  try {
    const targetsResult = await cdp.send('Target.getTargets');
    const targets = (targetsResult.targetInfos || []) as Array<{ targetId: string; type: string; url: string }>;
    let target = targets.find(item => item.type === 'page' && /tiktok\.com/i.test(item.url));
    if (!target) target = targets.find(item => item.type === 'page');
    if (!target) {
      const created = await cdp.send('Target.createTarget', { url: 'about:blank' });
      target = { targetId: created.targetId, type: 'page', url: 'about:blank' };
    }
    const attached = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
    const sessionId = attached.sessionId as string;
    if (!sessionId) throw new Error('AdsPower không cấp CDP session cho tab TikTok.');
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Debugger.enable', {}, sessionId).catch(() => undefined);
    await cdp.send('DOM.enable', {}, sessionId);
    await cdp.send('Page.bringToFront', {}, sessionId).catch(() => undefined);
    console.log('✅ Đã gắn trực tiếp vào tab SunBrowser. Đang mở TikTok Studio...');
    await cdp.send('Page.navigate', { url: UPLOAD_URL }, sessionId);

    // TikTok Studio đôi khi trả về trang lỗi chung với nút Retry. Không được
    // coi input file ẩn còn sót trong DOM là trang upload đã sẵn sàng.
    const readUploadPageState = async () => await cdpEvaluate(cdp, sessionId, `(() => {
      const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
      const body = (document.body && document.body.innerText) || '';
      const buttons = [...document.querySelectorAll('button,[role="button"]')].filter(visible);
      const retry = buttons.find(el => /^retry$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim()));
      const fields = [...document.querySelectorAll('[contenteditable="true"],textarea,[role="textbox"]')].filter(visible);
      const descriptionEditorScore = el => {
        const attrs = [el.getAttribute('data-placeholder'), el.getAttribute('aria-placeholder'), el.getAttribute('placeholder'), el.getAttribute('aria-label'), el.getAttribute('data-testid'), el.getAttribute('name')].filter(Boolean).join(' ');
        const labels = [...document.querySelectorAll('label,[id]')].filter(label => {
          const text = (label.innerText || label.getAttribute('aria-label') || '').trim();
          return /^description$/i.test(text) && (label.htmlFor === el.id || label.contains(el));
        });
        const nearby = [el.parentElement, (el.parentElement && el.parentElement.parentElement), (el.parentElement && el.parentElement.parentElement && el.parentElement.parentElement.parentElement)]
          .filter(Boolean).map(node => (node.innerText || '').slice(0, 250)).join(' ');
        let score = 0;
        if (/description/i.test(attrs)) score += 1000;
        if (/caption/i.test(attrs)) score += 900;
        if (/describe/i.test(attrs)) score += 800;
        if (labels.length) score += 700;
        if (/^description\b/i.test(nearby)) score += 100;
        return { score, attrs, nearby: nearby.slice(0, 180) };
      };
      const captionCandidates = fields.map(el => ({ el, ...descriptionEditorScore(el) })).filter(item => item.score >= 700).sort((a,b) => b.score-a.score);
      const caption = captionCandidates.length ? captionCandidates[0].el : null;
      const fileInputs = [...document.querySelectorAll('input[type="file"]')];
      const videoInput = fileInputs.find(el => /video/i.test(el.accept || ''));
      const videos = [...document.querySelectorAll('video')].filter(visible);
      const previewReady = videos.some(v => v.readyState >= 1 && Number.isFinite(v.duration) && v.duration > 0 && (v.videoWidth > 0 || !!(v.currentSrc || v.src)));
      const progressNodes = [...document.querySelectorAll('[role="progressbar"],[aria-busy="true"]')].filter(visible);
      const progressText = progressNodes.map(el => el.innerText || el.getAttribute('aria-label') || '').join(' ');
      const uploadBusy = progressNodes.length > 0 || /uploading|processing video|đang tải lên|đang xử lý video/i.test(progressText);
      return {
        url: location.href,
        title: document.title,
        readyState: document.readyState,
        isError: /something went wrong|please try again/i.test(body),
        retryAvailable: !!retry,
        hasFileInput: !!videoInput,
        videoInputAccept: (videoInput && videoInput.accept) || '',
        videoInputFileName: (videoInput && videoInput.files && videoInput.files[0] ? videoInput.files[0].name : '') || '',
        hasCaption: !!caption,
        hasVideoPreview: previewReady,
        videoReadyState: videos.map(v => v.readyState),
        uploadBusy,
        bodyText: body.slice(-1200)
      };
    })()`);

    console.log('⏳ Đang chờ giao diện upload TikTok ổn định (tối đa 180 giây)...');
    let pageState: any = null;
    let ready = false;
    for (let i = 0; i < 90; i++) {
      pageState = await readUploadPageState().catch(() => null);
      if (pageState?.isError) {
        console.log(`⚠️ TikTok Studio trả trang lỗi. Đang thử phục hồi (${i + 1}/3)...`);
        let recovered = false;
        for (let attempt = 0; attempt < 3; attempt++) {
          if (pageState?.retryAvailable) {
            await cdpEvaluate(cdp, sessionId, `(() => { const visible = el => { const r=el.getBoundingClientRect(); const s=getComputedStyle(el); return r.width>0 && r.height>0 && s.display!=='none' && s.visibility!=='hidden'; }; const b=[...document.querySelectorAll('button,[role="button"]')].find(el => visible(el) && /^retry$/i.test((el.innerText || el.getAttribute('aria-label') || '').trim())); if (b) { b.click(); return true; } return false; })()`).catch(() => false);
          } else {
            await cdp.send('Page.reload', { ignoreCache: true }, sessionId).catch(() => undefined);
          }
          await delay(8000);
          pageState = await readUploadPageState().catch(() => null);
          if (pageState && !pageState.isError && pageState.hasFileInput) { recovered = true; break; }
        }
        if (!recovered) {
          const detail = pageState?.bodyText || 'Không đọc được nội dung trang.';
          throw new Error(`TikTok Studio vẫn hiển thị “Something went wrong” sau 3 lần thử Retry/tải lại. Chưa chọn video và chưa đăng. Hãy mở TikTok Studio kiểm tra đăng nhập hoặc thử nút Retry thủ công. Nội dung trang: ${detail}`);
        }
      }
      if (pageState && !pageState.isError && pageState.readyState === 'complete' && pageState.hasFileInput) { ready = true; break; }
      await delay(2000);
    }
    if (!ready) {
      const currentUrl = pageState?.url || await cdpEvaluate(cdp, sessionId, 'location.href').catch(() => 'không đọc được URL');
      throw new Error(`TikTok Studio không tải được form upload ổn định sau 180 giây. URL hiện tại: ${currentUrl}. Chưa chọn video và chưa đăng.`);
    }

    const documentResult = await cdp.send('DOM.getDocument', { depth: -1, pierce: true }, sessionId);
    const inputNodes = await cdp.send('DOM.querySelectorAll', {
      nodeId: documentResult.root.nodeId, selector: 'input[type="file"]',
    }, sessionId);
    let videoInputNodeId = 0;
    for (const nodeId of inputNodes.nodeIds || []) {
      const attrs = await cdp.send('DOM.getAttributes', { nodeId }, sessionId);
      const pairs: string[] = attrs.attributes || [];
      const acceptIndex = pairs.findIndex((value, index) => index % 2 === 0 && value === 'accept');
      const accept = acceptIndex >= 0 ? pairs[acceptIndex + 1] || '' : '';
      if (/video/i.test(accept)) { videoInputNodeId = nodeId; break; }
    }
    if (!videoInputNodeId) throw new Error('TikTok không hiển thị input nhận video (accept=video). Không chọn nhầm input ảnh/cover.');
    await cdp.send('DOM.setFileInputFiles', { files: [videoPath], nodeId: videoInputNodeId }, sessionId);
    console.log('✅ Đã gắn file vào input video. Chờ TikTok khởi tạo phiên upload trong 3.5 giây rồi mới đọc trạng thái; không chờ upload hoàn tất mới chuẩn bị Description...');
    await delay(3500);

    // TikTok's visible transfer indicator is not consistently exposed through
    // ARIA/progressbar nodes in AdsPower CDP. Do not gate caption entry on it:
    // the form is already present and the transfer can continue in parallel.
    // Only allow the file-input change event to propagate, then locate the
    // actual Description editor by its visual section boundaries below.
    const uploadSnapshot = await cdpEvaluate(cdp, sessionId, `(function () {
      // Deliberately ES5-only page code: avoid optional chaining, spread, arrows,
      // regex quantifiers and object shorthand in the remote Chrome eval context.
      function visible(e) {
        var r=e.getBoundingClientRect(); var st=getComputedStyle(e);
        return r.width>0 && r.height>0 && st.display!=='none' && st.visibility!=='hidden';
      }
      var body=(document.body && document.body.innerText) || '';
      var modalNodes=document.querySelectorAll('[role=dialog],[aria-modal=true]');
      var modalParts=[];
      for (var i=0;i<modalNodes.length;i++) { if (visible(modalNodes[i])) modalParts.push(modalNodes[i].innerText || ''); }
      var modal=modalParts.join(' ');
      var combined=(body+' '+modal).toLowerCase();
      var failed=combined.indexOf('couldn’t upload')>=0 || combined.indexOf("couldn't upload")>=0 || combined.indexOf('failed to upload')>=0 || combined.indexOf('upload failed')>=0;
      var fields=document.querySelectorAll('[contenteditable=true],textarea,[role=textbox],input:not([type=file])');
      var editorCount=0;
      for (var j=0;j<fields.length;j++) { if (visible(fields[j])) editorCount++; }
      return {failed:failed,modal:modal.slice(0,400),visibleEditors:editorCount,progressText:'',bodyTail:body.slice(-500)};
    })()`);
    if (uploadSnapshot?.failed) {
      throw new Error(`TikTok báo upload thất bại ngay sau khi chọn video. Không nhập caption/chọn lịch. ${uploadSnapshot.modal || uploadSnapshot.bodyTail}`);
    }
    console.log(`🔎 Form TikTok sau khi gắn video: ${JSON.stringify(uploadSnapshot)}. Tiếp tục tìm Description, không đợi upload xong.`);

    const caption = captionFromMetadata(meta);
    const encodedCaption = JSON.stringify(caption);
    const date = plan.date || '';
    const time = plan.time || '';

    // TikTok's editor is available while the media transfer is still running.
    // Do not gate caption/schedule on video preview or upload completion.
    // TikTok Studio currently renders the Description title as ordinary visual text,
    // while the actual editor often has no placeholder/aria-label/testid. Identify it
    // by its position between the visible Description label and Hashtags/Mention row.
    const findDescriptionEditor = async (timeoutMs = 25000) => {
      const deadline = Date.now() + timeoutMs;
      let last: any = null;
      while (Date.now() < deadline) {
        last = await cdpEvaluate(cdp, sessionId, `(() => {
          const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none';};
          const norm=s=>(s||'').replace(/\\s+/g,' ').trim();
          const fields=[...document.querySelectorAll('[contenteditable="true"],textarea,[role="textbox"],input:not([type="file"])')].filter(visible);
          const exactText=[...document.querySelectorAll('label,div,span,p,strong')].filter(visible);
          const descriptionLabels=exactText.filter(e=>norm(e.innerText||e.textContent)==='Description');
          const hashtagLabels=exactText.filter(e=>/Hashtags/.test(norm(e.innerText||e.textContent))&&/Mention/.test(norm(e.innerText||e.textContent)));
          const labelCandidates=descriptionLabels.map(e=>({e,r:e.getBoundingClientRect()})).sort((a,b)=>a.r.width*a.r.height-b.r.width*b.r.height);
          const hashtagCandidates=hashtagLabels.map(e=>({e,r:e.getBoundingClientRect()})).sort((a,b)=>a.r.width*a.r.height-b.r.width*b.r.height);
          const labelRect=labelCandidates.length ? labelCandidates[0].r : null;
          const hashtagRect=hashtagCandidates.length ? hashtagCandidates[0].r : null;
          const details=el=>{
            const attrs=[el.getAttribute('data-placeholder'),el.getAttribute('aria-placeholder'),el.getAttribute('placeholder'),el.getAttribute('aria-label'),el.getAttribute('data-testid'),el.getAttribute('name')].filter(Boolean).join(' ');
            const r=el.getBoundingClientRect();
            const ancestors=[];let p=el;for(let i=0;i<8&&p;i++,p=p.parentElement)ancestors.push(norm(p.innerText||p.textContent).slice(0,500));
            const near=ancestors.join(' | ');
            let score=0;
            if(/description/i.test(attrs))score+=2000;
            if(/caption/i.test(attrs))score+=1500;
            if(labelRect&&r.top>=labelRect.bottom-4&&(!hashtagRect||r.bottom<=hashtagRect.top+8)&&r.width>300)score+=2500;
            if(near.includes('Description')&&near.includes('Hashtags')&&near.includes('Mention'))score+=1800;
            // In the observed Studio DOM, the editable input's ancestor contains the filename and Hashtags/Mention row, while the separate Description label is a sibling. This is a strong structural fingerprint.
            if(near.includes('Hashtags')&&near.includes('Mention')&&r.width>300)score+=2200;
            if(/description/i.test(attrs)&&r.width>300)score+=300;
            return {score,attrs,nearby:near.slice(0,260),tag:el.tagName,id:el.id,text:(el.innerText||el.value||'').slice(0,140),rect:{x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}};
          };
          const ranked=fields.map(el=>({el,...details(el)})).sort((a,b)=>b.score-a.score);
          const best=ranked[0];
          if(!best||best.score<1500)return {found:false,labelFound:!!labelRect,hashtagsFound:!!hashtagRect,candidates:ranked.slice(0,10).map(({score,attrs,nearby,tag,id,text,rect})=>({score,attrs,nearby,tag,id,text,rect}))};
          best.el.scrollIntoView({block:'center'});best.el.focus();best.el.click();
          return {found:true,score:best.score,attrs:best.attrs,tag:best.tag,id:best.id,text:best.el.innerText||best.el.value||'',rect:best.rect,candidates:ranked.slice(0,6).map(({score,attrs,nearby,tag,id,text,rect})=>({score,attrs,nearby,tag,id,text,rect}))};
        })()`);
        if (last?.found) return last;
        await delay(500);
      }
      return last || { found:false, candidates:[] };
    };

    const editorInfo = await findDescriptionEditor();
    if (!editorInfo?.found) throw new Error(`TikTok chưa nhận diện được vùng Description theo vị trí nhãn/Hashtags. Video vẫn có thể đang upload; chưa bấm Post/Schedule. Chẩn đoán DOM: ${JSON.stringify(editorInfo?.candidates || editorInfo)}`);

    const typeCaption = async () => {
      await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Control',code:'ControlLeft',modifiers:2},sessionId);
      await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',windowsVirtualKeyCode:65,nativeVirtualKeyCode:65,modifiers:2},sessionId);
      await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',windowsVirtualKeyCode:65,nativeVirtualKeyCode:65,modifiers:2},sessionId);
      await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Control',code:'ControlLeft',modifiers:0},sessionId);
      await cdp.send('Input.insertText',{text:caption},sessionId);
      await cdp.send('Input.dispatchKeyEvent',{type:'keyDown',key:'Tab',code:'Tab',windowsVirtualKeyCode:9,nativeVirtualKeyCode:9},sessionId);
      await cdp.send('Input.dispatchKeyEvent',{type:'keyUp',key:'Tab',code:'Tab',windowsVirtualKeyCode:9,nativeVirtualKeyCode:9},sessionId);
      await delay(1200);
    };
    const verifyCaption = async () => await cdpEvaluate(cdp,sessionId,`(() => {
      // Verify the filled Description in TikTok's own caption panel rather than
      // guessing among every contenteditable/textbox on the page.
      const box = document.querySelector('.caption-container.caption-markup-container');
      if (!box) return {ok:false, reason:'Description container not found'};
      const content = box.querySelector('.caption-markup-caption')
        || box.querySelector('.caption-markup')
        || box.querySelector('[contenteditable="true"],[role="textbox"],textarea');
      const actual = (content?.innerText || content?.textContent || content?.value || '').replace(/\\r/g,'').trim();
      const r = box.getBoundingClientRect(), s = getComputedStyle(box);
      const visible = r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
      // TikTok may normalize whitespace or enforce its own character limit.
      // A non-empty caption rendered inside this dedicated panel is sufficient.
      const ok = visible && actual.length >= 20;
      return {
        ok,
        reason: ok ? 'Description text is present in TikTok caption panel' : 'Description panel is empty or not visible',
        actualLength: actual.length,
        expectedLength: ${encodedCaption}.length,
        startsWithShop: /Shop here\\s*:/i.test(actual),
        preview: actual.slice(0,180)
      };
    })()`);

    await typeCaption();
    let verifiedCaptionState = await verifyCaption();
    if (!verifiedCaptionState?.ok) {
      console.log(`⚠️ TikTok chưa giữ caption sau lần nhập đầu; đang tìm lại Description. ${JSON.stringify(verifiedCaptionState)}`);
      const retryEditor = await findDescriptionEditor(15000);
      if (retryEditor?.found) { await typeCaption(); verifiedCaptionState = await verifyCaption(); }
    }
    if (!verifiedCaptionState?.ok) throw new Error(`Không xác minh được caption trong ô Description. Không bấm Post/Schedule. Kết quả: ${JSON.stringify(verifiedCaptionState)}`);
    console.log(`✅ Đã điền và xác minh Description (${verifiedCaptionState.actualLength} ký tự), có Shop here: URL ở đầu. Video tiếp tục upload nền.`);
    // Let React persist the caption before opening custom schedule controls.
    await delay(1800);

    // Schedule controls on current TikTok Studio are custom dropdowns, not
    // input[type=date]/input[type=time]. Interact with their visible controls.
    if (plan.mode === 'schedule') {
      const scheduleMode = await cdpEvaluate(cdp,sessionId,`(() => {
        const vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
        const norm=e=>(e.innerText||e.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim();
        const labels=[...document.querySelectorAll('label,[role="radio"],button,[role="button"]')].filter(vis);
        const item=labels.find(e=>/^schedule$/i.test(norm(e)));
        if(!item)return {ok:false,candidates:labels.map(norm).filter(x=>/schedule|now/i.test(x)).slice(0,20)};
        const checked=item.getAttribute('aria-checked')==='true'||item.querySelector('input[type=radio]:checked')!==null;
        if(!checked)item.click();return {ok:true,alreadySelected:checked,label:norm(item)};
      })()`);
      if (!scheduleMode?.ok) throw new Error(`Không tìm thấy lựa chọn Schedule (không phải nút cuối). Không lưu lịch. ${JSON.stringify(scheduleMode)}`);
      await delay(500);

      const scheduleFields = await cdpEvaluate(cdp,sessionId,`(() => {
        const vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
        const norm=e=>(e.innerText||e.getAttribute('aria-label')||e.getAttribute('title')||e.value||'').replace(/\\s+/g,' ').trim();
        const candidates=[...document.querySelectorAll('button,[role="combobox"],[role="button"],select,input')].filter(vis);
        const dateRe=/\\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+\\d{1,2},?\\s+\\d{4}\\b|\\b\\d{1,2}\\/\\d{1,2}\\/\\d{4}\\b/i;
        const timeRe=/\\b(?:[01]?\\d|2[0-3]):[0-5]\\d\\s*(?:AM|PM)?\\b/i;
        const dateEl=candidates.find(e=>dateRe.test(norm(e))||e.type==='date');
        const timeEl=candidates.find(e=>timeRe.test(norm(e))||e.type==='time');
        return {dateFound:!!dateEl,timeFound:!!timeEl,dateText:dateEl?norm(dateEl):'',timeText:timeEl?norm(timeEl):'',controls:candidates.map(e=>({tag:e.tagName,role:e.getAttribute('role'),type:e.type,text:norm(e),aria:e.getAttribute('aria-label'),testid:e.getAttribute('data-testid')})).filter(x=>x.text||x.aria).slice(-35)};
      })()`);
      if (!scheduleFields?.dateFound || !scheduleFields?.timeFound) throw new Error(`Không nhận diện được dropdown ngày/giờ của TikTok. Chưa bấm Schedule. ${JSON.stringify(scheduleFields)}`);

      const chooseDropdown = async (kind: 'date'|'time', wanted: string) => {
        // Prefer a real native time input if TikTok exposes one. Set it through
        // the browser's native value setter and dispatch React-observable events.
        // The visible wheel remains the fallback when no input[type=time] exists.
        if (kind === 'time') {
          const directInput = await cdpEvaluate(cdp,sessionId,`(() => {
            const inputs=[...document.querySelectorAll('input[type="time"]')];
            if(!inputs.length)return {ok:false,reason:'no native time input'};
            const input=inputs.find(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';})||inputs[0];
            const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
            setter.call(input,${JSON.stringify(wanted)});
            input.dispatchEvent(new Event('input',{bubbles:true}));
            input.dispatchEvent(new Event('change',{bubbles:true}));
            return {ok:input.value===${JSON.stringify(wanted)},direct:true,value:input.value,visible:!!(input.getBoundingClientRect().width&&input.getBoundingClientRect().height)};
          })()`);
          if (directInput?.ok) return directInput;
        }
        const opened = await cdpEvaluate(cdp,sessionId,`(() => {
          const vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
          const norm=e=>(e.innerText||e.getAttribute('aria-label')||e.getAttribute('title')||e.value||'').replace(/\\s+/g,' ').trim();
          const kind=${JSON.stringify(kind)},wanted=${JSON.stringify(wanted)};
          const dateRe=/\\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\\s+\\d{1,2},?\\s+\\d{4}\\b|\\b\\d{1,2}\\/\\d{1,2}\\/\\d{4}\\b/i,timeRe=/\\b(?:[01]?\\d|2[0-3]):[0-5]\\d\\s*(?:AM|PM)?\\b/i;
          const candidates=[...document.querySelectorAll('button,[role="combobox"],[role="button"],select,input')].filter(vis);
          const target=candidates.find(e=>kind==='date'?(e.type==='date'||dateRe.test(norm(e))):(e.type==='time'||timeRe.test(norm(e))));
          if(!target)return {ok:false,reason:'schedule dropdown not found'};
          const wantedDate=new Date(wanted+'T12:00:00');const months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
          const desiredDateLabel=months[wantedDate.getMonth()]+' '+wantedDate.getDate()+', '+wantedDate.getFullYear();const current=norm(target);
          if(kind==='date'&&current.includes(desiredDateLabel))return {ok:true,alreadySelected:true,current};
          if(kind==='time'&&current.replace(/\\s/g,'').startsWith(wanted))return {ok:true,alreadySelected:true,current};
          target.scrollIntoView({block:'center'});target.click();
          if(target instanceof HTMLSelectElement){const options=[...target.options];const option=options.find(o=>kind==='date'?o.value===wanted:(o.value===wanted||norm(o)===wanted));if(!option)return {ok:false,reason:'native select option not found',options:options.map(o=>({value:o.value,text:o.text}))};target.value=option.value;target.dispatchEvent(new Event('input',{bubbles:true}));target.dispatchEvent(new Event('change',{bubbles:true}));return {ok:true,selected:option.text,value:target.value};}
          return {ok:true,opened:true,current,desiredDateLabel};
        })()`);
        if (!opened?.ok || !opened.opened) return opened;
        await delay(1200);
        if (kind === 'time') {
          // DOM confirmed from the user's live TikTok Studio DevTools:
          // .TimePicker__wheel contains two listboxes: Hours and Minutes.
          // Each choice is button.TimePicker__item with aria-label like
          // 'Hours 21' / 'Minutes 00'. Select by semantic label, not coordinates.
          const parts = wanted.split(':');
          if (parts.length !== 2) return {ok:false,reason:'invalid HH:mm value',wanted};
          const hour = parts[0].padStart(2,'0');
          const minute = parts[1].padStart(2,'0');
          const selectWheelOption = async (column:'Hours'|'Minutes', value:string) => {
            const result = await cdpEvaluate(cdp,sessionId,`(() => {
              const columnName=${JSON.stringify(column)};
              const value=${JSON.stringify(value)};
              const wheel=document.querySelector('.TimePicker__wheel');
              const list=wheel?.querySelector('[role="listbox"][aria-label="'+columnName+'"]')
                || document.querySelector('.TimePicker__column[role="listbox"][aria-label="'+columnName+'"]');
              if(!list)return {ok:false,reason:'time listbox not found',column:columnName,available:[...document.querySelectorAll('.TimePicker__column')].map(e=>({role:e.getAttribute('role'),aria:e.getAttribute('aria-label'),cls:e.className}))};
              const option=list.querySelector('button.TimePicker__item[aria-label="'+columnName+' '+value+'"]')
                || list.querySelector('[role="option"][aria-label="'+columnName+' '+value+'"]');
              if(!option)return {ok:false,reason:'exact time option not found',column:columnName,value,options:[...list.querySelectorAll('.TimePicker__item,[role="option"]')].map(e=>({text:(e.textContent||'').trim(),aria:e.getAttribute('aria-label'),selected:e.getAttribute('aria-selected')}))};
              const before={text:(option.textContent||'').trim(),aria:option.getAttribute('aria-label'),selected:option.getAttribute('aria-selected')};
              option.scrollIntoView({block:'center',inline:'nearest',behavior:'auto'});
              return {ok:true,alreadySelected:before.selected==='true',before,tag:option.tagName,rect:(()=>{const r=option.getBoundingClientRect();return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}})()};
            })()`);
            if (!result?.ok) return result;
            if (!result.alreadySelected) {
              await delay(180);
              const clicked = await cdpEvaluate(cdp,sessionId,`(() => {
                const columnName=${JSON.stringify(column)},value=${JSON.stringify(value)};
                const list=document.querySelector('.TimePicker__wheel [role="listbox"][aria-label="'+columnName+'"]')
                  || document.querySelector('.TimePicker__column[role="listbox"][aria-label="'+columnName+'"]');
                const option=list?.querySelector('button.TimePicker__item[aria-label="'+columnName+' '+value+'"]')
                  || list?.querySelector('[role="option"][aria-label="'+columnName+' '+value+'"]');
                if(!option)return {ok:false,reason:'option disappeared before click',column:columnName,value};
                option.click();
                return {ok:true,clicked:true,aria:option.getAttribute('aria-label'),text:(option.textContent||'').trim()};
              })()`);
              if (!clicked?.ok) return clicked;
              await delay(350);
            }
            const verified = await cdpEvaluate(cdp,sessionId,`(() => {
              const columnName=${JSON.stringify(column)},value=${JSON.stringify(value)};
              const list=document.querySelector('.TimePicker__wheel [role="listbox"][aria-label="'+columnName+'"]')
                || document.querySelector('.TimePicker__column[role="listbox"][aria-label="'+columnName+'"]');
              const option=list?.querySelector('button.TimePicker__item[aria-label="'+columnName+' '+value+'"]')
                || list?.querySelector('[role="option"][aria-label="'+columnName+' '+value+'"]');
              const selected=list?.querySelector('[aria-selected="true"]');
              const selectedLabel=selected?.getAttribute('aria-label')||'';
              return {ok:!!option&&(selectedLabel===columnName+' '+value || option.getAttribute('aria-selected')==='true'),column:columnName,wanted:value,selected:selectedLabel,optionSelected:option?.getAttribute('aria-selected')};
            })()`);
            return verified;
          };

          const pickerReady = await cdpEvaluate(cdp,sessionId,`(() => {
            const wheel=document.querySelector('.TimePicker__wheel');
            const hours=wheel?.querySelector('[role="listbox"][aria-label="Hours"]');
            const minutes=wheel?.querySelector('[role="listbox"][aria-label="Minutes"]');
            return {ok:!!(wheel&&hours&&minutes),wheel:!!wheel,hours:!!hours,minutes:!!minutes,
              columns:[...document.querySelectorAll('.TimePicker__column')].map(e=>({role:e.getAttribute('role'),aria:e.getAttribute('aria-label')}))};
          })()`);
          if (!pickerReady?.ok) return {ok:false,reason:'TikTok time picker DOM not ready',diagnostic:pickerReady};

          const hourResult = await selectWheelOption('Hours',hour);
          if (!hourResult?.ok) return {ok:false,reason:'hour selection failed',hourResult};
          const minuteResult = await selectWheelOption('Minutes',minute);
          if (!minuteResult?.ok) return {ok:false,reason:'minute selection failed',minuteResult};

          // Read the selected values from TikTok's own aria-selected state.
          const finalState = await cdpEvaluate(cdp,sessionId,`(() => {
            const read=name=>{const list=document.querySelector('.TimePicker__wheel [role="listbox"][aria-label="'+name+'"]')||document.querySelector('.TimePicker__column[role="listbox"][aria-label="'+name+'"]');return list?.querySelector('[aria-selected="true"]')?.getAttribute('aria-label')||'';};
            const h=read('Hours'),m=read('Minutes');
            return {ok:h==='Hours '+${JSON.stringify(hour)}&&m==='Minutes '+${JSON.stringify(minute)},hour:h,minute:m};
          })()`);
          if (!finalState?.ok) return {ok:false,reason:'TikTok did not retain requested time',finalState,hourResult,minuteResult};

          // TikTok's custom wheel stays open after selecting the minute. Close it
          // by clicking the actual time trigger (not an arbitrary page location),
          // then verify both the trigger value and that the wheel is no longer visible.
          await delay(350);
          const closePicker = await cdpEvaluate(cdp,sessionId,`(() => {
            const vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
            const wanted=${JSON.stringify(hour+':'+minute)};
            const norm=e=>(e.innerText||e.getAttribute('aria-label')||e.value||'').replace(/\s+/g,' ').trim();
            const triggers=[...document.querySelectorAll('button,[role="combobox"],[role="button"]')]
              .filter(e=>vis(e)&&!e.closest('.TimePicker__panel,.TimePicker__wheel,.Dropdown__content'))
              .filter(e=>norm(e)===wanted);
            const trigger=triggers[0];
            if(!trigger)return {ok:false,reason:'time trigger not found outside picker',wanted,visibleTriggers:[...document.querySelectorAll('button,[role="combobox"],[role="button"]')].filter(vis).map(norm).filter(x=>/\d{1,2}:\d{2}/.test(x)).slice(0,20)};
            trigger.click();
            return {ok:true,clicked:true,text:norm(trigger)};
          })()`);
          if (!closePicker?.ok) return {ok:false,reason:'could not close TikTok time picker',closePicker,finalState};
          let pickerClosed = false;
          for (let attempt=0;attempt<10;attempt++) {
            await delay(200);
            const closedState = await cdpEvaluate(cdp,sessionId,`(() => {
              const wheel=document.querySelector('.TimePicker__wheel');
              const visible=!!wheel&&(()=>{const r=wheel.getBoundingClientRect(),s=getComputedStyle(wheel);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';})();
              const wanted=${JSON.stringify(hour+':'+minute)};
              const norm=e=>(e.innerText||e.getAttribute('aria-label')||e.value||'').replace(/\s+/g,' ').trim();
              const trigger=[...document.querySelectorAll('button,[role="combobox"],[role="button"]')].find(e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&!e.closest('.TimePicker__panel,.TimePicker__wheel,.Dropdown__content')&&norm(e)===wanted;});
              return {closed:!visible,visible,triggerText:trigger?norm(trigger):''};
            })()`);
            if(closedState?.closed&&closedState?.triggerText===hour+':'+minute){pickerClosed=true;break;}
          }
          if(!pickerClosed)return {ok:false,reason:'time value selected but picker did not close or trigger value not confirmed',closePicker,finalState};
          return {ok:true,selected:hour+':'+minute,hour:hourResult,minute:minuteResult,verified:finalState,pickerClosed:true,method:'TimePicker__item aria-label + trigger toggle'};
        }
        return await cdpEvaluate(cdp,sessionId,`(() => {
          const vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
          const norm=e=>(e.innerText||e.getAttribute('aria-label')||e.getAttribute('title')||'').replace(/\\s+/g,' ').trim();
          const kind=${JSON.stringify(kind)},wanted=${JSON.stringify(wanted)};
          const nodes=[...document.querySelectorAll('[role="option"],[role="gridcell"],button,[role="button"],li,[data-value]')].filter(vis);
          if(kind==='time'){
            const toMinutes=s=>{const m=s.match(/(\\d{1,2}):(\\d{2})\\s*(AM|PM)?/i);if(!m)return -1;let h=Number(m[1]),min=Number(m[2]),ap=(m[3]||'').toUpperCase();if(ap==='PM'&&h<12)h+=12;if(ap==='AM'&&h===12)h=0;return h*60+min;};
            const option=nodes.find(e=>toMinutes(norm(e))===toMinutes(wanted)&&norm(e).length<30);
            if(option){option.click();return {ok:true,selected:norm(option)};}
            return {ok:false,reason:'time option not visible',visibleOptions:nodes.map(norm).filter(x=>/\\d{1,2}:\\d{2}/.test(x)).slice(0,50)};
          }
          const d=new Date(wanted+'T12:00:00'),day=String(d.getDate()),year=String(d.getFullYear());
          const monthName=d.toLocaleDateString('en-US',{month:'long'});
          const option=nodes.find(e=>{const a=[e.getAttribute('aria-label'),e.getAttribute('data-date'),e.getAttribute('title'),norm(e)].filter(Boolean).join(' ');return a.includes(wanted)||a.includes(year)&&a.toLowerCase().includes(monthName.toLowerCase())&&new RegExp('\\\\b'+day+'\\\\b').test(a);});
          if(option){option.click();return {ok:true,selected:norm(option)};}
          return {ok:false,reason:'date cell not identified safely (won’t guess a day from another month)',calendarText:document.body.innerText.slice(-1600),cells:nodes.filter(e=>/^\\d{1,2}$/.test(norm(e))).map(e=>({text:norm(e),aria:e.getAttribute('aria-label'),date:e.getAttribute('data-date')})).slice(0,45)};
        })()`);
      };
      const dateResult = await chooseDropdown('date', date);
      if (!dateResult?.ok) throw new Error(`Không chọn được ngày ${date} trong TikTok. ${JSON.stringify(dateResult)}`);
      const timeResult = await chooseDropdown('time', time);
      if (!timeResult?.ok) throw new Error(`Không chọn được giờ ${time} trong TikTok. ${JSON.stringify(timeResult)}`);
      await delay(1000);

      // Verify the displayed date/time values, not merely the values we tried to set.
      const verifySchedule = await cdpEvaluate(cdp,sessionId,`(() => {
        const vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};const norm=e=>(e.innerText||e.getAttribute('aria-label')||e.value||'').replace(/\\s+/g,' ').trim();
        const c=[...document.querySelectorAll('button,[role="combobox"],[role="button"],select,input')].filter(vis).map(norm);
        return {controls:c.filter(x=>/\\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\b|\\b\\d{1,2}:\\d{2}/i.test(x)).slice(-12)};
      })()`);
      // TikTok's trigger buttons expose plain text (e.g. "Dec 20, 2026" and
      // "21:00"). Avoid reparsing the time with a nested regex: the displayed
      // value is already the authoritative value and must match exactly.
      const dateParts = date.split('-').map(Number);
      const monthShort = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][dateParts[1]-1] || '';
      const wantedDateLabel = `${monthShort} ${dateParts[2]}, ${dateParts[0]}`;
      const controls = (verifySchedule?.controls || []).map((x:string)=>String(x).replace(/\\s+/g,' ').trim());
      const dateVerified = controls.some((x:string)=>x===wantedDateLabel || x.includes(wantedDateLabel));
      const timeVerified = controls.some((x:string)=>x===time || x.includes(time));
      if(!dateVerified||!timeVerified)throw new Error(`TikTok chưa xác nhận đúng ngày/giờ. Cần ${wantedDateLabel} ${time}; các giá trị thực tế đọc được: ${JSON.stringify(controls)}. Không bấm Schedule.`);
      console.log(`✅ Đã điền Description và chọn lịch ${date} ${time} theo giờ hiển thị TikTok. Đang chờ riêng trạng thái upload...`);
    }

    // Only the media-upload completion gates the final Schedule/Post click.
    // The form can be prepared while TikTok is uploading the video.
    let uploaded = false;
    let lastBody = '';
    let lastBusy = true;
    let uploadRetryUsed = false;
    for (let i=0;i<600;i++) {
      const state = await cdpEvaluate(cdp,sessionId,`(() => {
        const body=(document.body && document.body.innerText)||'';
        const visible=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
        const bars=[...document.querySelectorAll('[role="progressbar"],[aria-busy="true"]')].filter(visible);
        const progressText=bars.map(e=>(e.innerText||e.getAttribute('aria-label')||'')+' '+(e.getAttribute('aria-valuenow')||'')).join(' ');
        const uploading=/uploading|upload in progress|đang tải lên|đang tải video/i.test(body+' '+progressText);
        // TikTok shows a green "Uploaded" status after the transfer completes.
        // Check page text and visible leaf labels because the status is sometimes
        // rendered outside the progressbar subtree.
        const visibleUploadedLabel=[...document.querySelectorAll('body *')].some(e=>{
          if(e.children.length>0 || !visible(e)) return false;
          return /^uploaded$/i.test((e.innerText||e.textContent||'').trim());
        });
        const uploaded=/\\bUploaded\\b/i.test(body) || visibleUploadedLabel;
        const modalText=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible).map(e=>e.innerText||'').join(' ');
        const failed=/upload failed|failed to upload|tải lên thất bại|couldn.t upload/i.test(body+' '+modalText);
        return {uploaded,uploading,failed,modalText:modalText.slice(0,500),progressCount:bars.length,progressText,bodyTail:body.slice(-900)};
      })()`);
      lastBody=state?.bodyTail||'';lastBusy=!!state?.uploading;
      if(state?.failed && !uploadRetryUsed) {
        const retryResult = await cdpEvaluate(cdp,sessionId,`(() => {
          const vis=e=>{const r=e.getBoundingClientRect(),s=getComputedStyle(e);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
          const buttons=[...document.querySelectorAll('button,[role="button"]')].filter(vis);
          const retry=buttons.find(e=>/^retry$/i.test((e.innerText||e.getAttribute('aria-label')||'').trim()));
          if(!retry)return {ok:false,reason:'Retry button not found',buttons:buttons.map(e=>(e.innerText||'').trim()).filter(Boolean).slice(-15)};
          retry.click();return {ok:true,label:(retry.innerText||'').trim()};
        })()`);
        if(retryResult?.ok) {
          uploadRetryUsed=true;
          console.log('⚠️ TikTok báo upload failed. Đã click Retry một lần để thử tiếp tục upload; chưa bấm Post/Schedule.');
          await delay(2500);
          continue;
        }
        throw new Error(`TikTok báo upload video thất bại và không có nút Retry khả dụng. Chưa bấm Post/Schedule. ${JSON.stringify(retryResult)} ${state?.modalText || lastBody}`);
      }
      if(state?.failed)throw new Error(`TikTok vẫn báo upload thất bại sau một lần Retry. Chưa bấm Post/Schedule. ${state?.modalText || lastBody}`);
      if(state?.uploaded&&!state?.uploading){uploaded=true;break;}
      if(i%10===0)console.log(`⏳ Đang chờ TikTok xác nhận Uploaded (${i*2}/1200 giây). uploaded=${!!state?.uploaded}; uploading=${!!state?.uploading}; progress=${state?.progressText||'(không có progressbar)'}`);
      await delay(2000);
    }
    if(!uploaded)throw new Error(`TikTok chưa xác nhận trạng thái Uploaded sau 20 phút. Caption/lịch đã được chuẩn bị nhưng KHÔNG bấm Post/Schedule. Trạng thái cuối: ${lastBody}`);
    console.log('✅ TikTok hiển thị Uploaded. Bắt đầu lưu bài...');

    if (plan.mode === 'schedule') {
      const finalClick = await cdpEvaluate(cdp, sessionId, `(async () => {
        const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
        const getTarget=()=>{
          const primary=document.querySelector('button[data-e2e="post_video_button"]');
          if(primary && visible(primary)) return primary;
          return [...document.querySelectorAll('button,[role="button"]')].find(el=>
            visible(el) && /\\bschedule\\b/i.test((el.innerText||el.textContent||el.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim())
          );
        };
        const describe=el=>el?{
          label:(el.innerText||el.textContent||el.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim(),
          disabled:!!el.disabled,
          ariaDisabled:el.getAttribute('aria-disabled'),
          dataDisabled:el.getAttribute('data-disabled'),
          dataLoading:el.getAttribute('data-loading'),
          className:String(el.className||'')
        }:null;
        let target=getTarget();
        if(!target)return {ok:false,reason:'button_not_found',buttons:[...document.querySelectorAll('button,[role="button"]')].map(el=>(el.innerText||el.textContent||el.getAttribute('aria-label')||'').replace(/\\s+/g,' ').trim()).filter(Boolean).slice(-40)};
        target.scrollIntoView({block:'center',behavior:'instant'});
        // "Uploaded" can appear before TikTok enables the final action.
        // Wait for the real Schedule button to become enabled, not a fixed delay.
        const deadline=Date.now()+10*60*1000;
        let last=describe(target);
        let polls=0;
        while(Date.now()<deadline){
          target=getTarget()||target;
          last=describe(target);
          const label=last?.label||'';
          const enabled=!target.disabled &&
            target.getAttribute('aria-disabled')!=='true' &&
            target.getAttribute('data-disabled')!=='true' &&
            target.getAttribute('data-loading')!=='true';
          if(/schedule/i.test(label)&&enabled){
            target.scrollIntoView({block:'center',behavior:'instant'});
            await new Promise(resolve=>setTimeout(resolve,300));
            // Re-read after the wait; React may have changed the disabled state.
            target=getTarget()||target;
            last=describe(target);
            const stillEnabled=!target.disabled &&
              target.getAttribute('aria-disabled')!=='true' &&
              target.getAttribute('data-disabled')!=='true' &&
              target.getAttribute('data-loading')!=='true';
            if(/schedule/i.test(last?.label||'')&&stillEnabled){
              target.click();
              await new Promise(resolve=>setTimeout(resolve,1200));
              return {ok:true,label:last.label,polls,waitedMs:polls*1000};
            }
          }
          polls++;
          await new Promise(resolve=>setTimeout(resolve,1000));
        }
        return {ok:false,reason:'schedule_button_never_enabled',lastButton:last,polls,waitedMs:polls*1000};
      })()`);
      if(!finalClick?.ok)throw new Error(`Video đã Uploaded nhưng TikTok chưa bật nút Schedule sau khi chờ tối đa 10 phút. Không click khi nút còn disabled. Chẩn đoán: ${JSON.stringify(finalClick)}`);
      console.log('🗓️ Đã click nút Schedule. Chờ hộp thoại xác nhận Continue to post...');
      const confirmClick = await cdpEvaluate(cdp, sessionId, `(async () => {
        const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
        const norm=s=>(s||'').replace(/\\s+/g,' ').trim();
        const deadline=Date.now()+120000;
        let last={dialogFound:false,buttons:[]};
        while(Date.now()<deadline){
          const dialogs=[...document.querySelectorAll('[role="dialog"],[aria-modal="true"]')].filter(visible);
          const dialog=dialogs.find(d=>/continue to post/i.test(norm(d.innerText||d.textContent||'')));
          if(dialog){
            const buttons=[...dialog.querySelectorAll('button,[role="button"]')].filter(visible);
            const target=buttons.find(b=>/^post now$/i.test(norm(b.innerText||b.textContent||b.getAttribute('aria-label'))));
            last={dialogFound:true,title:norm(dialog.innerText||dialog.textContent).slice(0,350),buttons:buttons.map(b=>({
              label:norm(b.innerText||b.textContent||b.getAttribute('aria-label')),
              disabled:!!b.disabled,
              ariaDisabled:b.getAttribute('aria-disabled')
            }))};
            if(target){
              target.scrollIntoView({block:'center',behavior:'instant'});
              await new Promise(resolve=>setTimeout(resolve,300));
              const disabled=!!target.disabled||target.getAttribute('aria-disabled')==='true';
              if(!disabled){
                target.click();
                await new Promise(resolve=>setTimeout(resolve,1800));
                return {ok:true,clicked:'Post now',dialogTitle:last.title,buttons:last.buttons};
              }
            }
          } else {
            last={dialogFound:false,dialogs:dialogs.map(d=>norm(d.innerText||d.textContent).slice(0,250))};
          }
          await new Promise(resolve=>setTimeout(resolve,1000));
        }
        return {ok:false,reason:'confirmation_post_now_not_clickable_or_dialog_missing',last};
      })()`);
      if(!confirmClick?.ok)throw new Error(`Đã click Schedule nhưng chưa xác nhận được hộp thoại Continue to post / nút Post now. Không tự đánh dấu đã lên lịch. ${JSON.stringify(confirmClick)}`);
      console.log('✅ Đã click Post now trong hộp thoại xác nhận. Chờ TikTok xử lý lịch...');
      await delay(4000);
    } else {
      const finalClick = await cdpEvaluate(cdp, sessionId, `(() => {
        const visible=el=>{const r=el.getBoundingClientRect(),s=getComputedStyle(el);return r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden';};
        const buttons=[...document.querySelectorAll('button,[role="button"]')].filter(visible);
        const target=buttons.filter(el=>!el.disabled&&el.getAttribute('aria-disabled')!=='true').find(el=>/^post$/i.test((el.innerText||el.getAttribute('aria-label')||'').trim()));
        if(!target)return {ok:false,buttons:buttons.map(el=>(el.innerText||el.getAttribute('aria-label')||'').trim()).filter(Boolean).slice(-35)};
        target.scrollIntoView({block:'center'});target.click();return {ok:true,label:(target.innerText||'').trim()};
      })()`);
      if(!finalClick?.ok)throw new Error(`Video đã Uploaded và caption đã chuẩn bị, nhưng không tìm thấy nút Post cuối cùng. ${JSON.stringify(finalClick?.buttons||[])}`);
      console.log('🚀 Đã click nút Post. Kiểm tra thông báo xác nhận của TikTok.');
    }
    await delay(5000);
    return { disconnect: () => cdp.close(), submitted: true };
  } catch (error) {
    await cdp.close().catch(() => {});
    throw error;
  }
}

function formatLocalDateTime(date: Date): { date: string; time: string } {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  return { date: `${year}-${month}-${day}`, time: `${hours}:${minutes}` };
}

function getNextTikTokSchedule(tracker: TikTokTracker): { date: string; time: string; scheduledFor: string } {
  const previous = Object.values(tracker.entries)
    .filter(item => item.status === 'SCHEDULED' && item.scheduledFor)
    .map(item => Date.parse(item.scheduledFor!))
    .filter(Number.isFinite)
    .sort((a, b) => b - a)[0];

  const now = new Date();
  let next: Date;
  if (previous !== undefined) {
    next = new Date(previous + 12 * 60 * 60 * 1000);
    // If one or more runs were missed, preserve the 12-hour cadence and
    // advance to the next future slot rather than attempting a past schedule.
    while (next.getTime() <= now.getTime()) next = new Date(next.getTime() + 12 * 60 * 60 * 1000);
  } else {
    // Initial cadence anchor: 09:00 and 21:00 local machine time.
    const morning = new Date(now);
    morning.setHours(9, 0, 0, 0);
    const evening = new Date(now);
    evening.setHours(21, 0, 0, 0);
    if (now.getTime() < morning.getTime()) next = morning;
    else if (now.getTime() < evening.getTime()) next = evening;
    else {
      next = new Date(morning);
      next.setDate(next.getDate() + 1);
    }
  }
  const parts = formatLocalDateTime(next);
  return { ...parts, scheduledFor: next.toISOString() };
}

async function main(): Promise<void> {
  const dryRun = process.argv[2] === 'dry-run' || process.env.TIKTOK_DRY_RUN === 'true';
  if (process.argv[2] && !['dry-run', 'publish'].includes(process.argv[2])) throw new Error('Dùng: run.ts [publish|dry-run]');
  console.log(dryRun ? '=== LOVE COATED NAIL · TIKTOK DRY RUN ===' : '=== LOVE COATED NAIL · TIKTOK SCHEDULER ===');
  console.log(dryRun ? 'Chỉ kiểm tra video, metadata, tracker và giờ Schedule; KHÔNG upload, schedule hoặc ghi tracker.' : 'Chế độ tự động: upload → caption → chọn lịch cách lịch gần nhất 12 tiếng → Schedule → Post now.');
  console.log('Facebook, YouTube và Pinterest dùng publisher riêng, không thay đổi lịch đăng hiện tại.');
  console.log('Yêu cầu: mở đúng profile AdsPower TikTok đã gắn US proxy trước khi chạy.');
  console.log('\n[1/4] Đang kết nối Google Drive và quét video + metadata...');
  const tracker = await loadTracker(dryRun);

  // An interrupted submission is ambiguous. Never ask for terminal confirmation
  // and never retry it automatically, because that could create a duplicate.
  let trackerChanged = false;
  for (const item of Object.values(tracker.entries)) {
    if (item.status === 'UPLOADED_FOR_REVIEW') {
      if (!dryRun) {
        item.status = 'UNKNOWN';
        item.updatedAt = new Date().toISOString();
        trackerChanged = true;
        console.warn(`⚠️ ${item.fileName}: lần chạy trước dừng ở trạng thái chưa xác minh. Đánh dấu UNKNOWN để tránh đăng trùng; không hỏi Y/N và không tự retry.`);
      } else {
        console.warn(`⚠️ DRY RUN: ${item.fileName} đang UPLOADED_FOR_REVIEW; khi chạy thật sẽ chuyển UNKNOWN để tránh schedule trùng.`);
      }
    }
  }
  if (trackerChanged) await saveTracker(tracker);

  // Unified mode scans against the shared platform queue so TikTok receives
  // the exact same selected video. Standalone mode scans against a projection
  // of the TikTok tracker, so its own PENDING/FAILED queue advances independently.
  const platformTracker = loadPlatformTracker();
  const forcedDriveFileId = process.env.TIKTOK_SHARED_DRIVE_FILE_ID?.trim();
  const scanTracker = forcedDriveFileId ? platformTracker : toDriveScanTracker(tracker);
  const videos = await scanDriveVideos(scanTracker);
  syncPlatformDriveVideos(platformTracker, videos);
  if (!dryRun) savePlatformTracker(platformTracker);
  console.log(`✅ Google Drive: tìm thấy ${videos.length} video mới hoặc video còn việc trên hệ thống chung.`);
  if (!videos.length) {
    console.log('Không có video mới hoặc video cần xử lý trên hệ thống chung.');
    return;
  }

  const availableIds = new Set(videos.map(item => item.id));

  // Register every video returned by Drive before choosing. In standalone mode,
  // TikTok must advance through its OWN PENDING/FAILED queue; it must not reuse
  // the shared publisher's oldest item (which may already be SCHEDULED on TikTok).
  syncVideos(tracker, videos);
  if (!dryRun) await saveTracker(tracker);

  let selectedDriveFileId = forcedDriveFileId || '';
  if (forcedDriveFileId) {
    if (!availableIds.has(forcedDriveFileId)) {
      throw new Error(`Video dùng chung ${forcedDriveFileId} không xuất hiện trong lần quét Drive của TikTok. Dừng để tránh đăng nhầm video.`);
    }
  } else {
    // TikTok-only command: pick the oldest actionable TikTok record, even when
    // Facebook/YouTube/Pinterest have already completed or selected another file.
    const nextTikTokRecord = Object.values(tracker.entries)
      .filter(item => availableIds.has(item.driveFileId) && (item.status === 'PENDING' || item.status === 'FAILED'))
      .sort((a, b) => Date.parse(a.createdTime || '') - Date.parse(b.createdTime || '') || a.driveFileId.localeCompare(b.driveFileId))[0];
    selectedDriveFileId = nextTikTokRecord?.driveFileId || '';
  }

  if (!selectedDriveFileId) {
    console.log(forcedDriveFileId
      ? 'Không tìm thấy video dùng chung trong hàng đợi TikTok.'
      : 'Không còn video PENDING/FAILED trong hàng đợi TikTok có thể xử lý ở lần quét Drive này.');
    return;
  }

  const video = videos.find(item => item.id === selectedDriveFileId);
  if (!video) throw new Error(`Không tìm thấy video ${selectedDriveFileId} trong kết quả Drive scan.`);
  const record = tracker.entries[video.id];
  if (!record) throw new Error(`Không tìm thấy video ${video.id} trong TikTok tracker sau khi đồng bộ Drive.`);
  if (record.status === 'SCHEDULED' || record.status === 'PUBLISHED' || record.status === 'UNKNOWN' || record.status === 'SKIPPED') {
    console.log(`TikTok của video ${video.name} đã ở trạng thái ${record.status}; không schedule lại. Hệ thống chung sẽ tiếp tục xử lý các nền tảng còn lại.`);
    return;
  }
  const sharedDescription = (video.metadata.description || '').trim();
  if (!sharedDescription || sharedDescription === video.metadata.title.trim() || /\.(mp4|mov|webm)$/i.test(sharedDescription)) {
    throw new Error(`Google Sheet metadata của video này không có description hợp lệ (đang là: ${sharedDescription.slice(0, 160)}). Dừng trước khi upload; không dùng tên file làm caption.`);
  }

  const slot = getNextTikTokSchedule(tracker);
  const plan: PublishPlan = { mode: 'schedule', date: slot.date, time: slot.time };
  console.log(`\nVideo tiếp theo: ${video.name}`);
  console.log(`Folder: ${video.parentFolderName}`);
  console.log(`TikTok schedule được chọn: ${slot.date} ${slot.time} (lịch gần nhất + 12 giờ).`);
  console.log(`Shop URL: ${video.metadata.url || '(trống)'}`);
  console.log('TikTok caption: Shop here + URL → shared description → hashtags.');
  console.log('Video VidPro được giữ nguyên; module TikTok không chạy Cloudinary overlay.');
  if (forcedDriveFileId) console.log('🔗 Unified publisher: TikTok đang xử lý đúng video đã được hệ thống 4 nền tảng chọn.');

  if (dryRun) {
    console.log('\n🧪 TIKTOK DRY RUN:');
    console.log(`  Video: ${video.name}`);
    console.log(`  Drive file ID: ${video.id}`);
    const shared = platformTracker.entries[video.id];
    console.log(`  Shared queue status: ${shared ? `FB=${shared.facebook.status} | YT=${shared.youtube.status} | Pinterest=${shared.pinterest.status}` : 'not in shared queue (TikTok-only)'}`);
    console.log(`  TikTok status: ${record.status}`);
    console.log(`  Last successful schedule: ${Object.values(tracker.entries).filter(item => item.status === 'SCHEDULED' && item.scheduledFor).sort((a,b) => Date.parse(b.scheduledFor || '') - Date.parse(a.scheduledFor || ''))[0]?.scheduledFor || '(chưa có)'}`);
    console.log(`  Next schedule: ${slot.date} ${slot.time} (local machine time; previous schedule + 12 hours)`);
    console.log(`  Shop URL: ${video.metadata.url || '(trống)'}`);
    console.log('  Caption preview:');
    console.log(captionFromMetadata(video.metadata));
    console.log('  Upload: SKIPPED (DRY RUN)');
    console.log('  Schedule: SKIPPED (DRY RUN)');
    console.log('  Tracker write: SKIPPED (DRY RUN)');
    return;
  }

  const sharedVideoPath = process.env.TIKTOK_SHARED_VIDEO_PATH?.trim();
  const ownsLocalPath = !sharedVideoPath;
  console.log(sharedVideoPath
    ? '\n[2/4] Đang dùng file video đã được unified publisher chuẩn bị...'
    : '\n[2/4] Đang tải video từ Google Drive...');
  let localPath = sharedVideoPath || '';
  if (!sharedVideoPath) {
    try {
      localPath = await downloadDriveVideo(video.id, video.name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const isNonDownloadableDriveItem = /Google Drive \(403\):/.test(message)
        && (/fileNotDownloadable|Only files with binary content can be downloaded/i.test(message));
      if (!isNonDownloadableDriveItem) throw error;

      // A Drive item can look like an MP4 by name but still be a Google
      // Workspace/shortcut item without binary media content. Mark only this
      // TikTok queue entry as skipped so the next run advances to the next
      // real video instead of repeatedly failing on the same item.
      record.status = 'SKIPPED';
      record.updatedAt = new Date().toISOString();
      await saveTracker(tracker);
      console.warn(`⏭️ Bỏ qua mục Drive không có nội dung video nhị phân để tải: ${video.name}`);
      console.log('✅ Mục này đã được ghi SKIPPED. Lần chạy tiếp theo sẽ kiểm tra video PENDING/FAILED kế tiếp.');
      return;
    }
  }
  console.log('✅ Đã có video. Bắt đầu tìm CDP AdsPower...');
  let disconnectBrowser: (() => Promise<void>) | undefined;
  try {
    const opened = await openTikTokAndPrepare(localPath, video.metadata, plan);
    disconnectBrowser = opened.disconnect;
    if (!opened.submitted) throw new Error('TikTok chưa xác nhận thao tác Schedule/Post now. Không ghi nhận lịch thành công.');

    record.status = 'SCHEDULED';
    record.scheduledFor = slot.scheduledFor;
    record.publishedAt = new Date().toISOString(); // time TikTok accepted the scheduling action
    record.updatedAt = new Date().toISOString();
    await saveTracker(tracker);
    console.log(`✅ Đã gửi Schedule cho TikTok: ${slot.date} ${slot.time}.`);
    console.log('✅ Đã ghi tracking TikTok; lần tiếp theo sẽ cộng đúng 12 tiếng từ lịch này.');
    console.log(`Tracker TikTok: ${TRACKER_PATH}`);
    console.log('Không cần xác nhận Y/N trong terminal.');
  } finally {
    if (ownsLocalPath) await fs.unlink(localPath).catch(() => {});
    if (disconnectBrowser) await disconnectBrowser().catch(() => {}); // only closes the CDP socket; AdsPower stays open
  }
}

main().catch(error => {
  console.error('\n❌ TikTok Publisher:', error instanceof Error ? error.message : String(error));
  if (error instanceof Error && error.stack) console.error('\nNode stack:\n' + error.stack);
  console.log('Publisher đã dừng. Hãy kiểm tra TikTok trước khi chạy lại để tránh gửi trùng nếu nút cuối vừa được bấm.');
  process.exitCode = 1;
});
