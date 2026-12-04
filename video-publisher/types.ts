export type PlatformStatus = 'PENDING' | 'PUBLISHING' | 'PUBLISHED' | 'SUBMITTED' | 'FAILED' | 'UNKNOWN';

export type VideoMetadata = {
  title: string;
  description: string;
  cta: string;
  hashtag: string;
  url: string;
};

export type DriveVideo = {
  id: string;
  name: string;
  mimeType: string;
  createdTime: string;
  modifiedTime?: string;
  size?: string;
  webViewLink?: string;
  parentFolderId: string;
  parentFolderName: string;
  metadataFileId: string;
  metadata: VideoMetadata;
};

export type PlatformRecord = {
  status: PlatformStatus;
  postId?: string;
  url?: string;
  publishedAt?: string;
  submittedAt?: string;
  lastAttemptAt?: string;
  error?: string;
};

export type TrackerEntry = {
  driveFileId: string;
  fileName: string;
  createdTime: string;
  folderName: string;
  metadata: VideoMetadata;
  facebook: PlatformRecord;
  youtube: PlatformRecord;
  updatedAt: string;
};

export type Tracker = {
  version: 1;
  updatedAt: string;
  lastCompletedDate?: string;
  entries: Record<string, TrackerEntry>;
};
