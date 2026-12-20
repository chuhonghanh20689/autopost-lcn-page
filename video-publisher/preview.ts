import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config } from './config';
import { scanDriveVideos, downloadDriveVideo } from './drive';
import { loadTracker, syncDriveVideos, getNextEntry } from './tracker';
import { prepareVideoWithCloudinaryOverlay } from './cloudinary-overlay';

async function main(): Promise<void> {
  const tracker = loadTracker();
  console.log('🔎 Đang quét tăng dần Drive để tìm video kế tiếp cần đăng...');
  const videos = await scanDriveVideos(tracker);
  if (!videos.length) throw new Error('Không tìm thấy video mới hoặc video PENDING/FAILED cần kiểm tra trên Google Drive.');
  syncDriveVideos(tracker, videos);
  const available = new Set(videos.map(video => video.id));
  const next = getNextEntry(tracker, available);
  if (!next) {
    console.log('✅ Không có video PENDING/FAILED cần đăng để tạo preview.');
    return;
  }
  const driveVideo = videos.find(video => video.id === next.driveFileId);
  if (!driveVideo) throw new Error('Không tìm thấy file video trong lần quét Drive hiện tại.');

  console.log(`🎬 Preview video: ${next.fileName}`);
  console.log('ℹ️ Chỉ tạo file xem trước; không đăng Facebook, YouTube, Pinterest và không ghi thay đổi vào tracker.');

  const sourcePath = await downloadDriveVideo(driveVideo.id, driveVideo.name);
  let renderedPath = sourcePath;
  try {
    if (/^VIDPRO(?:_|$)/i.test(driveVideo.parentFolderName)) {
      console.log(`🎬 Video thuộc folder VidPro (${driveVideo.parentFolderName}): preview video gốc, không thêm Cloudinary text overlay.`);
      renderedPath = sourcePath;
    } else {
      renderedPath = await prepareVideoWithCloudinaryOverlay(sourcePath);
    }
    const previewDir = path.resolve('./data/preview');
    await fs.mkdir(previewDir, { recursive: true });
    const safeName = path.parse(driveVideo.name).name.replace(/[^a-zA-Z0-9._-]/g, '_');
    const previewPath = path.join(previewDir, `${safeName}_PREVIEW.mp4`);
    await fs.copyFile(renderedPath, previewPath);
    console.log(`✅ Preview đã sẵn sàng: ${previewPath}`);
    console.log('👀 Đang mở video bằng trình phát mặc định của Windows...');
    if (process.platform === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '""', previewPath], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      console.log(`Mở file này thủ công: ${previewPath}`);
    }
  } finally {
    if (renderedPath !== sourcePath) await fs.unlink(renderedPath).catch(() => {});
    await fs.unlink(sourcePath).catch(() => {});
  }
}

main().catch(error => {
  console.error('❌ Không tạo được video preview:', error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
