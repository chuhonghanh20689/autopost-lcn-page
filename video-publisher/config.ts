import path from 'node:path';
import dotenv from 'dotenv';

dotenv.config();

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Thiếu biến môi trường ${name} trong file .env`);
  return value;
}

export const config = {
  driveFolderId: process.env.GOOGLE_DRIVE_VIDEO_FOLDER_ID?.trim() || '1XPqPta8tk4MTp1tYFJCwMldVcZYXQoOF',
  driveClientId: () => required('GOOGLE_CLIENT_ID'),
  driveClientSecret: () => required('GOOGLE_CLIENT_SECRET'),
  driveRefreshToken: () => required('GOOGLE_REFRESH_TOKEN'),
  youtubeClientId: () => required('YOUTUBE_CLIENT_ID'),
  youtubeClientSecret: () => required('YOUTUBE_CLIENT_SECRET'),
  youtubeRefreshToken: () => required('YOUTUBE_REFRESH_TOKEN'),
  facebookPageName: process.env.FB_PAGE_NAME?.trim() || 'Love Coated Nail',
  facebookPageUrl: () => required('FB_PAGE_URL'),
  facebookProfileDir: path.resolve(process.env.FB_PROFILE_DIR || './fbpost/.browser-profile'),
  // Always publish publicly. Do not let an old .env value leave Shorts private.
  youtubePrivacy: 'public' as const,
  youtubeCategoryId: process.env.YOUTUBE_CATEGORY_ID || '26',
  youtubeMadeForKids: (process.env.YOUTUBE_MADE_FOR_KIDS || 'false').toLowerCase() === 'true',
  trackerFile: path.resolve(process.env.VIDEO_TRACKER_FILE || './data/posting-tracker.json'),
  tempDir: path.resolve(process.env.VIDEO_TEMP_DIR || './data/tmp'),
  maxFacebookCaptionChars: Number(process.env.FB_MAX_CAPTION_CHARS || 5000),
  maxYoutubeDescriptionBytes: 5000,
  maxYoutubeTitleChars: 100,
  dryRun: (process.env.VIDEO_PUBLISH_DRY_RUN || 'true').toLowerCase() === 'true',
};
