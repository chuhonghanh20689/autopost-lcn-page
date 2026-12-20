import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config } from './config';
import { scanDriveVideos, downloadDriveVideo } from './drive';
import { loadTracker, saveTracker, syncDriveVideos, getNextEntry, platformNeedsPost } from './tracker';
import { postVideoToFacebookPage } from './facebook';
import { uploadToYoutube } from './youtube';
import { uploadVideoToPinterest } from './pinterest';
import { prepareVideoWithCloudinaryOverlay } from './cloudinary-overlay';
import type { PlatformRecord, TrackerEntry } from './types';

const lockFile = `${config.trackerFile}.lock`;

function acquireLock(): void {
  try { fsSyncWriteLock(); }
  catch { throw new Error('Một tiến trình publisher khác đang chạy (hoặc còn file lock). Kiểm tra và xóa file posting-tracker.json.lock nếu chắc chắn không có tiến trình nào chạy.'); }
}
function fsSyncWriteLock(): void {
  const fs = require('node:fs') as typeof import('node:fs');
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const fd = fs.openSync(lockFile, 'wx');
  fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  fs.closeSync(fd);
}
function releaseLock(): void {
  const fs = require('node:fs') as typeof import('node:fs');
  try { fs.unlinkSync(lockFile); } catch { /* ignore */ }
}

function setPlatform(entry: TrackerEntry, platform: 'facebook' | 'youtube' | 'pinterest', record: PlatformRecord): void {
  entry[platform] = record;
  entry.updatedAt = new Date().toISOString();
}

async function main(): Promise<void> {
  acquireLock();
  try {
    const tracker = loadTracker();
    console.log('🔎 Đang quét tăng dần Drive theo mốc tracker...');
    const videos = await scanDriveVideos(tracker);
    console.log(`📁 Tìm thấy ${videos.length} video trong các folder cần kiểm tra.`);
    syncDriveVideos(tracker, videos);
    if (!config.dryRun) saveTracker(tracker);

    // A crash during an in-flight operation must never trigger an automatic duplicate.
    for (const entry of Object.values(tracker.entries)) {
      for (const platform of ['facebook', 'youtube', 'pinterest'] as const) {
        if (entry[platform].status === 'PUBLISHING') {
          entry[platform] = { status: 'UNKNOWN', lastAttemptAt: entry[platform].lastAttemptAt, error: 'Tiến trình trước bị dừng khi đang đăng. Hãy kiểm tra nền tảng trước khi đặt lại trạng thái.' };
        }
      }
    }
    if (!config.dryRun) saveTracker(tracker);

    const availableDriveFileIds = new Set(videos.map(video => video.id));
    const stalePendingCount = Object.values(tracker.entries).filter(entry =>
      !availableDriveFileIds.has(entry.driveFileId) &&
      (platformNeedsPost(entry.facebook) || platformNeedsPost(entry.youtube) || platformNeedsPost(entry.pinterest))
    ).length;
    if (stalePendingCount > 0) {
      console.warn(`⚠️ Bỏ qua ${stalePendingCount} entry PENDING/FAILED không còn xuất hiện trong lần quét Drive này. Lịch sử tracker được giữ nguyên.`);
    }

    const next = getNextEntry(tracker, availableDriveFileIds);
    if (!next) { console.log('✅ Không còn video hiện có trên Drive cần đăng.'); return; }
    const driveVideo = videos.find(v => v.id === next.driveFileId);
    if (!driveVideo) throw new Error(`Video ${next.driveFileId} có trong tracker nhưng không tìm thấy trong Drive.`);

    console.log(`🎬 Video được chọn: ${next.fileName}`);
    console.log(`🕒 Tạo lúc: ${next.createdTime}`);
    console.log(`📌 Facebook: ${next.facebook.status} | YouTube: ${next.youtube.status} | Pinterest: ${next.pinterest.status}`);
    console.log('🎵 TikTok: sẽ được gọi bằng TikTok Publisher riêng, dùng tracker Schedule 12 giờ độc lập.');
    // UNKNOWN is isolated per platform: never retry that platform automatically,
    // but do not block the other platform from publishing.
    if (next.facebook.status === 'UNKNOWN') {
      console.warn('⚠️ Facebook đang UNKNOWN: bỏ qua Facebook để tránh đăng trùng; YouTube vẫn được xử lý độc lập.');
    }
    if (next.youtube.status === 'UNKNOWN') {
      console.warn('⚠️ YouTube đang UNKNOWN: bỏ qua YouTube để tránh đăng trùng; các nền tảng khác được xử lý theo điều kiện phụ thuộc.');
    }
    if (next.pinterest.status === 'UNKNOWN') console.warn('⚠️ Pinterest đang UNKNOWN: bỏ qua để tránh tạo Pin trùng.');
    if (config.dryRun) {
      console.log('🧪 DRY RUN: không tải file và không đăng. Nội dung sẽ dùng:');
      console.log(JSON.stringify({ title: next.metadata.title, description: next.metadata.description, cta: next.metadata.cta, hashtag: next.metadata.hashtag, url: next.metadata.url, pinterestBoardId: process.env.PINTEREST_BOARD_ID || '(missing)', pinterestVideoSectionName: process.env.PINTEREST_VIDEO_SECTION_NAME || 'Videos' }, null, 2));
      return;
    }

    const videoPath = await downloadDriveVideo(driveVideo.id, driveVideo.name);
    let publishVideoPath = videoPath;
    const failures: string[] = [];
    try {
      // VIDPRO-generated videos already have their own visual treatment.
      // Do not add the LCN Social Cloudinary labels to those videos.
      if (/^VIDPRO(?:_|$)/i.test(driveVideo.parentFolderName)) {
        console.log(`🎬 Video thuộc folder VidPro (${driveVideo.parentFolderName}): bỏ qua Cloudinary text overlay.`);
        publishVideoPath = videoPath;
      } else {
        // Prepare one shared Cloudinary-rendered MP4 before publishing anywhere.
        // All three platforms receive exactly the same processed video.
        publishVideoPath = await prepareVideoWithCloudinaryOverlay(videoPath);
      }
      // TikTok uses its own 12-hour Schedule tracker and AdsPower publisher.
      // Run it against the exact same selected Drive video and the same prepared
      // MP4 used by Facebook/YouTube/Pinterest. Its failure must not block the
      // other three platforms, and its tracker remains separate.
      console.log('\n🎵 [TikTok] Bắt đầu Schedule video dùng chung...');
      const tsxCli = path.resolve('node_modules', 'tsx', 'dist', 'cli.mjs');
      const tikTokResult = spawnSync(process.execPath, [
        tsxCli,
        path.resolve('tiktok-publisher', 'run.ts'),
        'publish',
      ], {
        cwd: process.cwd(),
        stdio: 'inherit',
        windowsHide: true,
        env: {
          ...process.env,
          TIKTOK_SHARED_DRIVE_FILE_ID: driveVideo.id,
          TIKTOK_SHARED_VIDEO_PATH: publishVideoPath,
          TIKTOK_DRY_RUN: 'false',
        },
      });
      if (tikTokResult.error) {
        const message = `Không khởi chạy được TikTok Publisher: ${tikTokResult.error.message}`;
        failures.push(`TikTok: ${message}`);
        console.error(`❌ ${message}`);
      } else if (tikTokResult.status !== 0) {
        const message = `TikTok Publisher kết thúc với exit code ${tikTokResult.status}. Kiểm tra TikTok và tracker riêng trước khi retry để tránh Schedule trùng.`;
        failures.push(`TikTok: ${message}`);
        console.error(`❌ ${message}`);
      } else {
        console.log('✅ TikTok Publisher đã kết thúc; kiểm tra TIKTOK-SCHEDULE-TRACKER.json để xác nhận lịch.');
      }

      // Facebook and YouTube are attempted independently. A failure on one
      // platform must not prevent the other platform from publishing.
      if (next.facebook.status !== 'UNKNOWN' && platformNeedsPost(next.facebook)) {
        setPlatform(next, 'facebook', { status: 'PUBLISHING', lastAttemptAt: new Date().toISOString() });
        saveTracker(tracker);
        try {
          const result = await postVideoToFacebookPage(publishVideoPath, next.metadata);
          setPlatform(next, 'facebook', {
            status: result.status,
            postId: result.id,
            url: result.url,
            ...(result.status === 'PUBLISHED'
              ? { publishedAt: new Date().toISOString() }
              : { submittedAt: new Date().toISOString(), error: result.message || 'Facebook đã nhận yêu cầu đăng Reel; cần xác minh trạng thái cuối.' })
          });
          saveTracker(tracker);
          console.log(result.status === 'PUBLISHED'
            ? '✅ Facebook Page đã xác nhận đăng Reel.'
            : '🟡 Facebook đã nhận Reel (SUBMITTED); giữ nguyên trạng thái để tránh đăng trùng.');
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          const uncertain = message.includes('không xác nhận được kết quả');
          setPlatform(next, 'facebook', {
            status: uncertain ? 'UNKNOWN' : 'FAILED',
            lastAttemptAt: new Date().toISOString(),
            error: message
          });
          saveTracker(tracker);
          failures.push(`Facebook: ${message}`);
          console.error(`❌ Facebook: ${message}`);
        }
      }

      if (next.youtube.status !== 'UNKNOWN' && platformNeedsPost(next.youtube)) {
        setPlatform(next, 'youtube', { status: 'PUBLISHING', lastAttemptAt: new Date().toISOString() });
        saveTracker(tracker);
        try {
          const result = await uploadToYoutube(publishVideoPath, next.metadata);
          setPlatform(next, 'youtube', {
            status: 'PUBLISHED',
            postId: result.id,
            url: result.url,
            publishedAt: new Date().toISOString()
          });
          saveTracker(tracker);
          console.log(`✅ YouTube đã đăng: ${result.url}`);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          setPlatform(next, 'youtube', {
            status: 'FAILED',
            lastAttemptAt: new Date().toISOString(),
            error: message
          });
          saveTracker(tracker);
          failures.push(`YouTube: ${message}`);
          console.error(`❌ YouTube: ${message}`);
        }
      }

      // Pinterest video Pins run after Facebook + YouTube. YouTube's public
      // thumbnail is used as Pinterest's required cover_image_url. Facebook
      // SUBMITTED counts as accepted; UNKNOWN/FAILED never silently advances.
      const facebookAccepted = ['PUBLISHED', 'SUBMITTED'].includes(next.facebook.status);
      const youtubePublished = next.youtube.status === 'PUBLISHED';
      if (!next.pinterest.status || (next.pinterest.status !== 'UNKNOWN' && platformNeedsPost(next.pinterest))) {
        if (facebookAccepted && youtubePublished) {
          setPlatform(next, 'pinterest', { status: 'PUBLISHING', lastAttemptAt: new Date().toISOString() });
          saveTracker(tracker);
          try {
            const result = await uploadVideoToPinterest(publishVideoPath, next.metadata, next.youtube.postId || '');
            setPlatform(next, 'pinterest', { status: 'PUBLISHED', postId: result.id, url: result.url, publishedAt: new Date().toISOString() });
            saveTracker(tracker);
            console.log(`✅ Pinterest Video Pin đã đăng: ${result.url}`);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            setPlatform(next, 'pinterest', { status: 'FAILED', lastAttemptAt: new Date().toISOString(), error: message });
            saveTracker(tracker);
            failures.push(`Pinterest: ${message}`);
            console.error(`❌ Pinterest: ${message}`);
          }
        } else {
          console.log(`⏳ Pinterest đang chờ Facebook (PUBLISHED/SUBMITTED) và YouTube (PUBLISHED). FB=${next.facebook.status}, YT=${next.youtube.status}.`);
        }
      }

      saveTracker(tracker);
      if (failures.length) {
        console.error(`⚠️ Video chưa hoàn tất trên mọi nền tảng: ${failures.join(' | ')}`);
      } else {
        console.log('🎉 Các nền tảng có thể đăng đã được xử lý. Kiểm tra tracker để xác nhận trạng thái cuối.');
      }
    } finally {
      if (publishVideoPath !== videoPath) await fs.unlink(publishVideoPath).catch(() => {});
      await fs.unlink(videoPath).catch(() => {});
    }
  } finally {
    releaseLock();
  }
}

main().catch(error => { console.error('❌ Publisher thất bại:', error); process.exitCode = 1; });
