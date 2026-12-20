import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import dotenv from 'dotenv';
dotenv.config();
import { scanDriveVideos, downloadDriveVideo } from '../video-publisher/drive';
import type { DriveVideo, VideoMetadata } from '../video-publisher/types';

type TikTokRecord = {
  driveFileId: string;
  fileName: string;
  folderName: string;
  status: 'PENDING' | 'UPLOADED_FOR_REVIEW' | 'PUBLISHED' | 'SKIPPED';
  publishedAt?: string;
  updatedAt: string;
};
type TikTokTracker = { version: 1; updatedAt: string; entries: Record<string, TikTokRecord> };

const ROOT = path.resolve('.');
const TRACKER_PATH = path.join(ROOT, 'data', 'tiktok-tracker.json');
const ADSPOWER_CDP_PORT = process.env.ADSPOWER_CDP_PORT?.trim() || '';
const execFileAsync = promisify(execFile);
const UPLOAD_URL = 'https://www.tiktok.com/tiktokstudio/upload';

function captionFromMetadata(meta: VideoMetadata): string {
  return [meta.title, meta.description, meta.cta, meta.url, meta.hashtag]
    .map(value => (value || '').trim())
    .filter(Boolean)
    .join('\n\n')
    .replace(/\n{3,}/g, '\n\n');
}

async function loadTracker(): Promise<TikTokTracker> {
  await fs.mkdir(path.dirname(TRACKER_PATH), { recursive: true });
  try {
    const parsed = JSON.parse(await fs.readFile(TRACKER_PATH, 'utf8')) as TikTokTracker;
    if (parsed.version !== 1 || !parsed.entries) throw new Error('Invalid tracker');
    return parsed;
  } catch {
    const tracker: TikTokTracker = { version: 1, updatedAt: new Date().toISOString(), entries: {} };
    await saveTracker(tracker);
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
        status: 'PENDING',
        updatedAt: new Date().toISOString(),
      };
    }
  }
}

async function waitForUploadUi(page: Page): Promise<void> {
  const fileInput = page.locator('input[type="file"]').first();
  await fileInput.waitFor({ state: 'attached', timeout: 120000 });
}

async function fillCaption(page: Page, caption: string): Promise<void> {
  const candidates = [
    page.locator('[contenteditable="true"]').filter({ visible: true }),
    page.locator('textarea').filter({ visible: true }),
  ];
  for (const candidateGroup of candidates) {
    const count = await candidateGroup.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const candidate = candidateGroup.nth(i);
      const placeholder = (await candidate.getAttribute('data-placeholder').catch(() => null)) ||
        (await candidate.getAttribute('placeholder').catch(() => null)) || '';
      const aria = (await candidate.getAttribute('aria-label').catch(() => null)) || '';
      const description = `${placeholder} ${aria}`.toLowerCase();
      if (description.includes('describe') || description.includes('caption') || description.includes('video') || count === 1) {
        await candidate.click();
        await candidate.fill(caption).catch(async () => {
          await candidate.press('Control+A');
          await candidate.type(caption, { delay: 2 });
        });
        return;
      }
    }
  }
  throw new Error('Không tìm thấy ô caption TikTok. Mình đã dừng để bạn không đăng nhầm; giao diện có thể đã thay đổi.');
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
  profileChoices.forEach((target, index) => {
    console.log(`  ${index + 1}. Profile ${target.profileId || '(không xác định)'} · PID ${target.pid}`);
  });
  const rl = readline.createInterface({ input: stdin, output: stdout });
  const answer = (await rl.question('Chọn đúng profile TikTok [1]: ')).trim();
  rl.close();
  const selected = Number(answer || '1');
  if (!Number.isInteger(selected) || selected < 1 || selected > profileChoices.length) {
    throw new Error('Lựa chọn profile AdsPower không hợp lệ.');
  }
  return profileChoices[selected - 1].endpoint;

  throw new Error(
    'Không tìm thấy CDP endpoint của SunBrowser AdsPower. Hãy mở profile (cửa sổ trình duyệt riêng phải đang chạy), đợi trang tải xong rồi chạy lại. ' +
    'Publisher đọc cổng động từ DevToolsActivePort; host bridge 20725 không phải CDP port.',
  );
}

async function openTikTokAndPrepare(videoPath: string, meta: VideoMetadata): Promise<{ browser: Browser; context: BrowserContext }> {
  console.log('\nĐang tìm profile AdsPower đã được bạn mở thủ công...');
  console.log('Yêu cầu: mở đúng profile TikTok đã gắn US proxy trước khi chạy publisher.');
  const cdpEndpoint = await resolveAdsPowerCdpEndpoint();
  console.log(`🔗 Đang kiểm tra CDP tại ${cdpEndpoint}...`);

  // Read the browser WebSocket endpoint explicitly. AdsPower's Chromium build
  // can expose a valid HTTP discovery endpoint while Playwright's HTTP-to-WS
  // discovery takes longer than the default 30s timeout.
  const versionResponse = await fetch(`${cdpEndpoint}/json/version`, { signal: AbortSignal.timeout(15000) });
  if (!versionResponse.ok) {
    throw new Error(`AdsPower CDP trả HTTP ${versionResponse.status} khi đọc /json/version.`);
  }
  const versionInfo = await versionResponse.json() as {
    Browser?: string;
    webSocketDebuggerUrl?: string;
  };
  if (!versionInfo.webSocketDebuggerUrl) {
    throw new Error('AdsPower không trả webSocketDebuggerUrl trong /json/version.');
  }
  console.log(`✅ CDP phản hồi: ${versionInfo.Browser || 'Chromium'}`);
  console.log('🔗 Đang bắt tay Playwright với browser (timeout 120 giây)...');

  let browser: Browser;
  try {
    browser = await chromium.connectOverCDP(versionInfo.webSocketDebuggerUrl, {
      timeout: 120000,
    });
  } catch (wsError) {
    const wsMessage = wsError instanceof Error ? wsError.message : String(wsError);
    console.log(`⚠️ Kết nối WebSocket trực tiếp chưa thành công: ${wsMessage}`);
    console.log('🔁 Thử kết nối lại qua HTTP CDP với timeout 120 giây...');
    try {
      browser = await chromium.connectOverCDP(cdpEndpoint, {
        timeout: 120000,
      });
    } catch (httpError) {
      const httpMessage = httpError instanceof Error ? httpError.message : String(httpError);
      throw new Error(
        `Không hoàn tất được kết nối Playwright với AdsPower CDP. ` +
        `WebSocket: ${wsMessage}. HTTP fallback: ${httpMessage}. ` +
        `Hãy đóng riêng cửa sổ SunBrowser, mở lại profile AdsPower rồi chạy lại.`,
      );
    }
  }

  console.log('✅ Playwright đã kết nối AdsPower thành công.');
  const context = browser.contexts()[0];
  if (!context) throw new Error('Đã kết nối AdsPower nhưng không tìm thấy browser context.');
  const page = context.pages()[0] || await context.newPage();
  await page.goto(UPLOAD_URL, { waitUntil: 'domcontentloaded', timeout: 120000 });
  console.log('\nNếu TikTok yêu cầu đăng nhập, hãy đăng nhập trong profile AdsPower.');
  await waitForUploadUi(page);
  await page.locator('input[type="file"]').first().setInputFiles(videoPath);
  console.log('⏳ Đã chọn video. Đang chờ TikTok tải video và hiện ô caption...');
  await page.waitForTimeout(5000);
  await fillCaption(page, captionFromMetadata(meta));
  console.log('✅ Đã điền caption từ Google Sheet.');
  return { browser, context };
}

async function main(): Promise<void> {
  console.log('=== LOVE COATED NAIL · TIKTOK MANUAL PUBLISHER ===');
  console.log('Chế độ: AdsPower mở thủ công + upload + điền caption, KHÔNG tự bấm Post.');
  console.log('Trước khi chạy: mở AdsPower và mở profile TikTok đã gắn US proxy.');
  console.log('\n[1/4] Đang kết nối Google Drive và quét video + metadata...');
  const videos = await scanDriveVideos();
  console.log(`✅ Google Drive: tìm thấy ${videos.length} video có metadata hợp lệ.`);
  if (!videos.length) throw new Error('Không tìm thấy video có metadata hợp lệ trong Google Drive.');
  const tracker = await loadTracker();
  syncVideos(tracker, videos);
  await saveTracker(tracker);

  const interrupted = Object.values(tracker.entries).filter(item => item.status === 'UPLOADED_FOR_REVIEW');
  if (interrupted.length) {
    const rlRecovery = readline.createInterface({ input: stdin, output: stdout });
    for (const item of interrupted) {
      const answer = (await rlRecovery.question(
        `Video "${item.fileName}" lần trước đã được mở trên TikTok nhưng chưa xác nhận kết quả. Đã đăng thành công chưa? [Y=đã đăng / N=đưa về hàng chờ]: `
      )).trim().toLowerCase();
      item.status = answer === 'y' || answer === 'yes' ? 'PUBLISHED' : 'PENDING';
      if (item.status === 'PUBLISHED') item.publishedAt = new Date().toISOString();
      item.updatedAt = new Date().toISOString();
    }
    rlRecovery.close();
    await saveTracker(tracker);
  }

  const video = videos.find(item => tracker.entries[item.id]?.status === 'PENDING');
  if (!video) {
    console.log('Không còn video PENDING cho TikTok.');
    return;
  }
  const record = tracker.entries[video.id];
  console.log(`\nVideo tiếp theo: ${video.name}`);
  console.log(`Folder: ${video.parentFolderName}`);
  console.log(`Title: ${video.metadata.title}`);
  console.log('\nVideo VidPro được giữ nguyên; module TikTok không chạy Cloudinary overlay.');

  console.log('\n[2/4] Đang tải video từ Google Drive...');
  const localPath = await downloadDriveVideo(video.id, video.name);
  console.log('✅ Đã tải video. Bắt đầu tìm CDP AdsPower...');
  let browser: Browser | undefined;
  try {
    const opened = await openTikTokAndPrepare(localPath, video.metadata);
    browser = opened.browser;
    record.status = 'UPLOADED_FOR_REVIEW';
    record.updatedAt = new Date().toISOString();
    await saveTracker(tracker);

    console.log('\n====================================================');
    console.log('TikTok đã được chuẩn bị trong Chrome.');
    console.log('1. Kiểm tra video, caption, privacy và cover trên TikTok.');
    console.log('2. TỰ BẠN bấm Post khi đã sẵn sàng.');
    console.log('3. Sau khi đăng thành công, quay lại cửa sổ terminal và nhấn Enter.');
    console.log('   Nếu chưa đăng / có lỗi, nhập N rồi Enter để giữ video chờ xử lý.');
    console.log('====================================================');
    const rl = readline.createInterface({ input: stdin, output: stdout });
    const answer = (await rl.question('\nĐã bấm Post thành công? [Enter = Có / N = Chưa]: ')).trim().toLowerCase();
    rl.close();
    if (answer === 'n' || answer === 'no') {
      record.status = 'PENDING';
      console.log('Đã giữ video ở trạng thái PENDING để lần sau thử lại.');
    } else {
      record.status = 'PUBLISHED';
      record.publishedAt = new Date().toISOString();
      console.log('✅ Đã ghi nhận video đã đăng TikTok.');
    }
    record.updatedAt = new Date().toISOString();
    await saveTracker(tracker);
    console.log(`Tracker TikTok: ${TRACKER_PATH}`);
    console.log('Đã ngắt kết nối publisher. Nếu AdsPower vẫn mở, profile sẽ tiếp tục chạy.');

  } finally {
    await fs.unlink(localPath).catch(() => {});
    if (browser) await browser.close().catch(() => {}); // disconnects Playwright from the externally launched AdsPower browser
  }
}

main().catch(error => {
  console.error('\n❌ TikTok Publisher:', error instanceof Error ? error.message : String(error));
  console.log('Không có thao tác Post tự động nào được thực hiện.');
  process.exitCode = 1;
});
