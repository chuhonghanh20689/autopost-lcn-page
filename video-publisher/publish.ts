import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
import { scanDriveVideos, downloadDriveVideo } from './drive';
import { loadTracker, saveTracker, syncDriveVideos, getNextEntry, platformNeedsPost } from './tracker';
import { postVideoToFacebookPage } from './facebook';
import { uploadToYoutube } from './youtube';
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

function setPlatform(entry: TrackerEntry, platform: 'facebook' | 'youtube', record: PlatformRecord): void {
  entry[platform] = record;
  entry.updatedAt = new Date().toISOString();
}

async function main(): Promise<void> {
  acquireLock();
  try {
    console.log('🔎 Đang quét Drive và đọc metadata...');
    const videos = await scanDriveVideos();
    console.log(`📁 Tìm thấy ${videos.length} video hợp lệ.`);
    const tracker = loadTracker();
    syncDriveVideos(tracker, videos);
    saveTracker(tracker);

    // A crash during an in-flight operation must never trigger an automatic duplicate.
    for (const entry of Object.values(tracker.entries)) {
      for (const platform of ['facebook', 'youtube'] as const) {
        if (entry[platform].status === 'PUBLISHING') {
          entry[platform] = { status: 'UNKNOWN', lastAttemptAt: entry[platform].lastAttemptAt, error: 'Tiến trình trước bị dừng khi đang đăng. Hãy kiểm tra nền tảng trước khi đặt lại trạng thái.' };
        }
      }
    }
    saveTracker(tracker);

    const availableDriveFileIds = new Set(videos.map(video => video.id));
    const stalePendingCount = Object.values(tracker.entries).filter(entry =>
      !availableDriveFileIds.has(entry.driveFileId) &&
      (platformNeedsPost(entry.facebook) || platformNeedsPost(entry.youtube))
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
    console.log(`📌 Facebook: ${next.facebook.status} | YouTube: ${next.youtube.status}`);
    // UNKNOWN is isolated per platform: never retry that platform automatically,
    // but do not block the other platform from publishing.
    if (next.facebook.status === 'UNKNOWN') {
      console.warn('⚠️ Facebook đang UNKNOWN: bỏ qua Facebook để tránh đăng trùng; YouTube vẫn được xử lý độc lập.');
    }
    if (next.youtube.status === 'UNKNOWN') {
      console.warn('⚠️ YouTube đang UNKNOWN: bỏ qua YouTube để tránh đăng trùng; Facebook vẫn được xử lý độc lập.');
    }
    if (config.dryRun) {
      console.log('🧪 DRY RUN: không tải file và không đăng. Nội dung sẽ dùng:');
      console.log(JSON.stringify({ title: next.metadata.title, description: next.metadata.description, cta: next.metadata.cta, hashtag: next.metadata.hashtag, url: next.metadata.url }, null, 2));
      return;
    }

    const videoPath = await downloadDriveVideo(driveVideo.id, driveVideo.name);
    const failures: string[] = [];
    try {
      // Facebook and YouTube are attempted independently. A failure on one
      // platform must not prevent the other platform from publishing.
      if (next.facebook.status !== 'UNKNOWN' && platformNeedsPost(next.facebook)) {
        setPlatform(next, 'facebook', { status: 'PUBLISHING', lastAttemptAt: new Date().toISOString() });
        saveTracker(tracker);
        try {
          const result = await postVideoToFacebookPage(videoPath, next.metadata);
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
          const result = await uploadToYoutube(videoPath, next.metadata);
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

      saveTracker(tracker);
      if (failures.length) {
        console.error(`⚠️ Video chưa hoàn tất trên mọi nền tảng: ${failures.join(' | ')}`);
      } else {
        console.log('🎉 Các nền tảng có thể đăng đã được xử lý. Kiểm tra tracker để xác nhận trạng thái cuối.');
      }
    } finally {
      await fs.unlink(videoPath).catch(() => {});
    }
  } finally {
    releaseLock();
  }
}

main().catch(error => { console.error('❌ Publisher thất bại:', error); process.exitCode = 1; });
