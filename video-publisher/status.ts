import { loadTracker } from './tracker';
const tracker = loadTracker();
const rows = Object.values(tracker.entries).sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime));
console.log(`Tổng video: ${rows.length}`);
console.log(`Hoàn tất: ${rows.filter(x => ['PUBLISHED', 'SKIPPED'].includes(x.facebook.status) && ['PUBLISHED', 'SUBMITTED', 'SKIPPED'].includes(x.youtube.status) && ['PUBLISHED', 'SKIPPED'].includes(x.pinterest.status)).length}`);
console.log(`Còn lại: ${rows.filter(x => !['PUBLISHED', 'SKIPPED'].includes(x.facebook.status) || !['PUBLISHED', 'SUBMITTED', 'SKIPPED'].includes(x.youtube.status) || !['PUBLISHED', 'SKIPPED'].includes(x.pinterest.status)).length}`);
for (const row of rows) {
  console.log(`${row.createdTime} | ${row.fileName} | FB=${row.facebook.status}${row.facebook.url ? ` (${row.facebook.url})` : ''} | YT=${row.youtube.status}${row.youtube.url ? ` (${row.youtube.url})` : ''} | PIN=${row.pinterest.status}${row.pinterest.url ? ` (${row.pinterest.url})` : ''}`);
  if (row.facebook.error) console.log(`  FB lỗi: ${row.facebook.error}`);
  if (row.youtube.error) console.log(`  YT lỗi: ${row.youtube.error}`);
  if (row.pinterest.error) console.log(`  Pinterest lỗi: ${row.pinterest.error}`);
}
