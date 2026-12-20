import { scanDriveVideos } from './drive';
import { loadTracker, saveTracker, syncDriveVideos } from './tracker';

async function main() {
  const tracker = loadTracker();
  const videos = await scanDriveVideos(tracker);
  syncDriveVideos(tracker, videos);
  saveTracker(tracker);
  console.log(`Đã kiểm tra ${videos.length} video trong các folder mới hoặc còn PENDING/FAILED.`);
  for (const video of videos) {
    const entry = tracker.entries[video.id];
    console.log(`${video.createdTime} | ${video.name} | FB=${entry.facebook.status} | YT=${entry.youtube.status} | PIN=${entry.pinterest.status} | ${video.parentFolderName}`);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
