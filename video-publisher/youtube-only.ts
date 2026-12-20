import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config';
import { scanDriveVideos, downloadDriveVideo } from './drive';
import { loadTracker, saveTracker, syncDriveVideos, platformNeedsPost } from './tracker';
import { uploadToYoutube } from './youtube';
import { prepareVideoWithCloudinaryOverlay } from './cloudinary-overlay';
import type { TrackerEntry } from './types';

const mode = process.argv[2] || 'dry-run';
if (mode !== 'dry-run' && mode !== 'publish') {
  throw new Error('Dùng: npm run videos:youtube:dry-run hoặc npm run videos:youtube:publish');
}

async function main(): Promise<void> {
  console.log('=== LOVE COATED NAIL · YOUTUBE-ONLY PUBLISHER ===');
  console.log(`Chế độ: ${mode === 'dry-run' ? 'DRY RUN – không đăng' : 'PUBLISH – đăng YouTube duy nhất'}`);
  console.log(`YouTube route: ${config.usProxyEnabled ? 'US PROXY' : 'DIRECT (không qua proxy)'}`);
  if (mode === 'publish' && !config.usProxyEnabled) {
    throw new Error('US_PROXY_ENABLED chưa bật. Dừng để tránh upload YouTube bằng IP Việt Nam. Hãy bật proxy trong .env và chạy npm run proxy:test trước.');
  }

  console.log('\n[1/4] Đang quét Google Drive và metadata...');
  const tracker = loadTracker();
  const videos = await scanDriveVideos(tracker);
  console.log(`✅ Tìm thấy ${videos.length} video trong các folder cần kiểm tra.`);
  syncDriveVideos(tracker, videos);
  saveTracker(tracker);

  const available = new Set(videos.map(v => v.id));
  const pending = Object.values(tracker.entries)
    .filter((entry: TrackerEntry) => available.has(entry.driveFileId) && entry.youtube.status === 'PENDING')
    .sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || a.driveFileId.localeCompare(b.driveFileId));

  if (!pending.length) {
    const retryable = Object.values(tracker.entries).filter((entry: TrackerEntry) => available.has(entry.driveFileId) && entry.youtube.status === 'FAILED');
    console.log('⚠️ Không có video YouTube=PENDING để đăng.');
    if (retryable.length) console.log(`Có ${retryable.length} video FAILED; script không tự retry để tránh đăng trùng. Hãy kiểm tra YouTube Studio và tracker trước.`);
    console.log('Không thay đổi trạng thái Facebook hoặc Pinterest.');
    return;
  }

  const entry = pending[0];
  const driveVideo = videos.find(v => v.id === entry.driveFileId)!;
  console.log(`\nVideo được chọn: ${entry.fileName}`);
  console.log(`Folder: ${entry.folderName}`);
  console.log(`YouTube status: ${entry.youtube.status}`);
  console.log(`Facebook status (không đụng tới): ${entry.facebook.status}`);
  console.log(`Pinterest status (không đụng tới): ${entry.pinterest.status}`);
  console.log(`Title: ${entry.metadata.title}`);
  console.log(`Description length: ${entry.metadata.description.length} ký tự`);
  console.log(`URL: ${entry.metadata.url || '(trống)'}`);

  if (mode === 'dry-run') {
    console.log('\n🧪 DRY RUN hoàn tất. Không tải file, không đăng và không thay đổi trạng thái publish.');
    console.log('Nếu video/metadata đúng, chạy: npm run videos:youtube:publish');
    return;
  }

  console.log('\n[2/4] Đang tải video từ Google Drive...');
  const videoPath = await downloadDriveVideo(driveVideo.id, driveVideo.name);
  let uploadPath = videoPath;
  try {
    if (/^VIDPRO(?:_|$)/i.test(driveVideo.parentFolderName)) {
      console.log('🎬 Video VidPro: giữ nguyên file, không thêm Cloudinary overlay.');
    } else {
      console.log('Đang áp dụng Cloudinary overlay giống luồng Facebook/YouTube hiện tại...');
      uploadPath = await prepareVideoWithCloudinaryOverlay(videoPath);
    }

    console.log('\n[3/4] Đang upload duy nhất lên YouTube qua US proxy...');
    entry.youtube = { status: 'PUBLISHING', lastAttemptAt: new Date().toISOString() };
    entry.updatedAt = new Date().toISOString();
    saveTracker(tracker);

    try {
      const result = await uploadToYoutube(uploadPath, entry.metadata);
      entry.youtube = {
        status: 'PUBLISHED', postId: result.id, url: result.url,
        publishedAt: new Date().toISOString(),
      };
      entry.updatedAt = new Date().toISOString();
      saveTracker(tracker);
      console.log(`\n[4/4] ✅ YouTube upload thành công: ${result.url}`);
      console.log('Facebook và Pinterest không được gọi, không thay đổi tracker của hai nền tảng này.');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // Once the upload request starts, its outcome can be ambiguous on network
      // failure. Mark UNKNOWN to prevent an accidental duplicate upload.
      entry.youtube = {
        status: 'UNKNOWN', lastAttemptAt: new Date().toISOString(),
        error: `Kết quả upload chưa xác định; kiểm tra YouTube Studio trước khi thử lại. ${message}`,
      };
      entry.updatedAt = new Date().toISOString();
      saveTracker(tracker);
      throw error;
    }
  } finally {
    if (uploadPath !== videoPath) await fs.unlink(uploadPath).catch(() => {});
    await fs.unlink(videoPath).catch(() => {});
  }
}

main().catch(error => {
  console.error('❌ YouTube-only publisher:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
