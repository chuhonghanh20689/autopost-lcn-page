import fs from 'node:fs';
import path from 'node:path';
import { config } from './config';
import type { DriveVideo, PlatformRecord, Tracker, TrackerEntry } from './types';

function emptyRecord(): PlatformRecord { return { status: 'PENDING' }; }

export function loadTracker(): Tracker {
  if (!fs.existsSync(config.trackerFile)) return { version: 3, updatedAt: new Date().toISOString(), entries: {} };
  const parsed = JSON.parse(fs.readFileSync(config.trackerFile, 'utf8')) as any;
  if (![1, 2, 3].includes(parsed.version) || !parsed.entries) throw new Error('posting-tracker.json không đúng định dạng version 1/2/3.');
  // One-time migration: do not backfill Pinterest for historical videos already
  // published on Facebook + YouTube. New Drive videos added after this migration
  // retain Pinterest=PENDING and will publish to all platforms together.
  if (parsed.version < 3) {
    for (const entry of Object.values(parsed.entries) as TrackerEntry[]) {
      if (!entry.pinterest) entry.pinterest = emptyRecord();
      if (['PUBLISHED', 'SUBMITTED'].includes(entry.facebook?.status) &&
          entry.youtube?.status === 'PUBLISHED' &&
          entry.pinterest.status === 'PENDING') {
        entry.pinterest = {
          status: 'SKIPPED',
          error: 'Video lịch sử đã đăng Facebook và YouTube trước khi tích hợp Pinterest; không đăng bù để tránh đăng lại nội dung cũ.'
        };
      }
    }
  } else {
    for (const entry of Object.values(parsed.entries) as TrackerEntry[]) {
      if (!entry.pinterest) entry.pinterest = emptyRecord();
    }
  }
  parsed.version = 3;
  return parsed as Tracker;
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
        folderName: video.parentFolderName, parentFolderId: video.parentFolderId, metadata: video.metadata,
        facebook: emptyRecord(), youtube: emptyRecord(), pinterest: emptyRecord(), updatedAt: new Date().toISOString(),
      };
    } else {
      old.fileName = video.name;
      old.folderName = video.parentFolderName;
      old.parentFolderId = video.parentFolderId;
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
    .filter(e => platformNeedsPost(e.facebook) || platformNeedsPost(e.youtube) || platformNeedsPost(e.pinterest))
    .sort((a, b) => Date.parse(a.createdTime) - Date.parse(b.createdTime) || a.driveFileId.localeCompare(b.driveFileId))[0];
}
