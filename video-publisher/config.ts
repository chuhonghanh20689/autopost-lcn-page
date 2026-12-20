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
  // Dedicated US proxy is used only for YouTube OAuth/upload requests.
  usProxyEnabled: /^true$/i.test(process.env.US_PROXY_ENABLED || 'false'),
  usProxyProtocol: (process.env.US_PROXY_PROTOCOL || 'http').trim(),
  usProxyHost: process.env.US_PROXY_HOST?.trim() || '',
  usProxyPort: process.env.US_PROXY_PORT?.trim() || '',
  usProxyUsername: process.env.US_PROXY_USERNAME || '',
  usProxyPassword: process.env.US_PROXY_PASSWORD || '',
  pinterestEnv: (process.env.PINTEREST_ENV || 'production').trim().toLowerCase(),
  pinterestAppId: () => required('PINTEREST_APP_ID'),
  pinterestAppSecret: () => required('PINTEREST_APP_SECRET'),
  pinterestAccessToken: () => required('PINTEREST_ACCESS_TOKEN'),
  pinterestRefreshToken: () => process.env.PINTEREST_REFRESH_TOKEN?.trim() || '',
  pinterestTokenExpiresAt: Number(process.env.PINTEREST_TOKEN_EXPIRES_AT || 0),
  pinterestBoardId: () => required('PINTEREST_BOARD_ID'),
  pinterestVideoSectionName: process.env.PINTEREST_VIDEO_SECTION_NAME?.trim() || 'Videos',
  // Match the two-line Cloudinary promotional overlay from LCN Social Automation.
  cloudinaryCloudName: process.env.CLOUDINARY_CLOUD_NAME?.trim() || 'dgv72adr',
  cloudinaryApiKey: () => required('CLOUDINARY_API_KEY'),
  cloudinaryApiSecret: () => required('CLOUDINARY_API_SECRET'),
  cloudinaryOverlayEnabled: !/^false$/i.test(process.env.CLOUDINARY_TEXT_OVERLAY_ENABLED || 'true'),
  cloudinaryOverlayTopText: process.env.CLOUDINARY_TEXT_TOP || '1 Set: 20% Off | 3 Sets: ???% Off ... Oops!',
  cloudinaryOverlayBottomText: process.env.CLOUDINARY_TEXT_BOTTOM || 'Free Shipping Worldwide · 3 Days Only',
  cloudinaryOverlayFont: process.env.CLOUDINARY_TEXT_FONT || 'Georgia',
  cloudinaryOverlayNumberFont: process.env.CLOUDINARY_TEXT_NUMBER_FONT || 'Times New Roman',
  cloudinaryOverlayFontSize: Number(process.env.CLOUDINARY_TEXT_FONT_SIZE || 38),
  cloudinaryOverlayBold: /^true$/i.test(process.env.CLOUDINARY_TEXT_BOLD || 'false'),
  cloudinaryOverlayTextColor: (process.env.CLOUDINARY_TEXT_COLOR || '82434A').replace('#', '').toUpperCase(),
  cloudinaryOverlayBackgroundColor: (process.env.CLOUDINARY_TEXT_BACKGROUND || 'F8F1E8').replace('#', '').toUpperCase(),
  cloudinaryOverlayBackgroundOpacity: Number(process.env.CLOUDINARY_TEXT_BACKGROUND_OPACITY || 86),
  cloudinaryOverlayPadding: Number(process.env.CLOUDINARY_TEXT_PADDING || 10),
  cloudinaryOverlayCornerRadius: Number(process.env.CLOUDINARY_TEXT_CORNER_RADIUS || 14),
  cloudinaryOverlayTopOffset: Number(process.env.CLOUDINARY_TEXT_TOP_OFFSET || 90),
  cloudinaryOverlayBottomOffset: Number(process.env.CLOUDINARY_TEXT_BOTTOM_OFFSET || 90),
  trackerFile: path.resolve(process.env.VIDEO_TRACKER_FILE || './data/posting-tracker.json'),
  tempDir: path.resolve(process.env.VIDEO_TEMP_DIR || './data/tmp'),
  maxFacebookCaptionChars: Number(process.env.FB_MAX_CAPTION_CHARS || 5000),
  maxYoutubeDescriptionBytes: 5000,
  maxYoutubeTitleChars: 100,
  dryRun: (process.env.VIDEO_PUBLISH_DRY_RUN || 'true').toLowerCase() === 'true',
};
