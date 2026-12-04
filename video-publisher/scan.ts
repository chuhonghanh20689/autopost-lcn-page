import { scanDriveVideos } from './drive';
import { loadTracker, saveTracker, syncDriveVideos } from './tracker';

async function main() {
  const videos = await scanDriveVideos();
  const tracker = loadTracker();
  syncDriveVideos(tracker, videos);
  saveTracker(tracker);
  console.log(`Đã quét ${videos.length} video từ Drive.`);
  for (const video of videos) {
    const entry = tracker.entries[video.id];
    console.log(`${video.createdTime} | ${video.name} | FB=${entry.facebook.status} | YT=${entry.youtube.status} | ${video.parentFolderName}`);
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
