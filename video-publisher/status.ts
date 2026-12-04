import { loadTracker } from './tracker';
const tracker = loadTracker();
const rows = Object.values(tracker.entries).sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime));
console.log(`Tổng video: ${rows.length}`);
console.log(`Hoàn tất: ${rows.filter(x => x.facebook.status === 'PUBLISHED' && x.youtube.status === 'PUBLISHED').length}`);
console.log(`Còn lại: ${rows.filter(x => x.facebook.status !== 'PUBLISHED' || x.youtube.status !== 'PUBLISHED').length}`);
for (const row of rows) {
  console.log(`${row.createdTime} | ${row.fileName} | FB=${row.facebook.status}${row.facebook.url ? ` (${row.facebook.url})` : ''} | YT=${row.youtube.status}${row.youtube.url ? ` (${row.youtube.url})` : ''}`);
  if (row.facebook.error) console.log(`  FB lỗi: ${row.facebook.error}`);
  if (row.youtube.error) console.log(`  YT lỗi: ${row.youtube.error}`);
}
