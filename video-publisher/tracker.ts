import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import type { DriveVideo, PlatformRecord, Tracker, TrackerEntry } from './types';

function emptyRecord(): PlatformRecord { return { status: 'PENDING' }; }

export function loadTracker(): Tracker {
  if (!fs.existsSync(config.trackerFile)) return { version: 1, updatedAt: new Date().toISOString(), entries: {} };
  const parsed = JSON.parse(fs.readFileSync(config.trackerFile, 'utf8')) as Tracker;
  if (parsed.version !== 1 || !parsed.entries) throw new Error('posting-tracker.json không đúng định dạng version 1.');
  return parsed;
}

export function saveTracker(tracker: Tracker): void {
  fs.mkdirSync(path.dirname(config.trackerFile), { recursive: true });
  tracker.updatedAt = new Date().toISOString();
  const temp = `${config.trackerFile}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(tracker, null, 2), 'utf8');
  fs.renameSync(temp, config.trackerFile);
}

export function syncDriveVideos(tracker: Tracker, videos: DriveVideo[]): void {
  for (const video of videos) {
    const old = tracker.entries[video.id];
    if (!old) {
      tracker.entries[video.id] = {
        driveFileId: video.id, fileName: video.name, createdTime: video.createdTime,
        folderName: video.parentFolderName, metadata: video.metadata,
        facebook: emptyRecord(), youtube: emptyRecord(), updatedAt: new Date().toISOString(),
      };
    } else {
      old.fileName = video.name;
      old.folderName = video.parentFolderName;
      old.metadata = video.metadata;
      old.updatedAt = new Date().toISOString();
    }
  }
}

export function platformNeedsPost(record: PlatformRecord): boolean {
  return record.status === 'PENDING' || record.status === 'FAILED';
}

// Ignore already-submitted/unknown/published platform states. Only genuinely actionable
// PENDING or FAILED records may make a Drive video eligible for selection.
export function getNextEntry(tracker: Tracker, availableDriveFileIds: ReadonlySet<string>): TrackerEntry | undefined {
  return Object.values(tracker.entries)
    // Keep historical tracker entries, but only publish files confirmed by the latest Drive scan.
    .filter(e => availableDriveFileIds.has(e.driveFileId))
    .filter(e => platformNeedsPost(e.facebook) || platformNeedsPost(e.youtube))
    .sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || a.driveFileId.localeCompare(b.driveFileId))[0];
}
