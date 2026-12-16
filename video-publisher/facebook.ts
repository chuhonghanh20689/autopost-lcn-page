import { chromium, type Locator, type Page } from '@playwright/test';
import { config } from './config';
import { buildFacebookCaption } from './copy';
import type { VideoMetadata } from './types';

const wait = (page: Page, ms = 1000) => page.waitForTimeout(ms);

async function firstVisible(locators: Locator[]): Promise<Locator | null> {
  for (const locator of locators) {
    const count = await locator.count().catch(() => 0);
    for (let i = count - 1; i >= 0; i--) {
      const candidate = locator.nth(i);
      if (await candidate.isVisible().catch(() => false)) return candidate;
    }
  }
  return null;
}

function reelsTabUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  // The Page's Reel creation entry point is exposed on its Reels tab.
  url.searchParams.set('sk', 'reels_tab');
  return url.toString();
}

async function bodyText(page: Page): Promise<string> {
  return page.locator('body').innerText().catch(() => '');
}

async function setVideoFile(page: Page, videoPath: string): Promise<void> {
  // Reel creation exposes a file input, sometimes hidden by Facebook's custom UI.
  const inputs = page.locator('input[type="file"]');
  const count = await inputs.count();
  for (let i = count - 1; i >= 0; i--) {
    const input = inputs.nth(i);
    const accept = (await input.getAttribute('accept').catch(() => '')) || '';
    if (!accept || /video|\*/i.test(accept)) {
      await input.setInputFiles(videoPath);
      await wait(page, 7000);
      return;
    }
  }

  const upload = await firstVisible([
    page.getByText(/add video|thêm video|select video|chọn video/i).last(),
    page.getByText(/add media|thêm phương tiện/i).last(),
  ]);
  if (upload) {
    const chooserPromise = page.waitForEvent('filechooser', { timeout: 7000 }).catch(() => null);
    await upload.click();
    const chooser = await chooserPromise;
    if (chooser) {
      await chooser.setFiles(videoPath);
      await wait(page, 7000);
      return;
    }
  }
  throw new Error('Không tìm thấy ô upload video trong trình tạo Reel. Video chưa được tải lên.');
}

async function fillReelCaption(page: Page, caption: string): Promise<void> {
  const candidates = [
    page.getByPlaceholder(/describe your reel|mô tả thước phim|write a caption|viết chú thích/i).last(),
    page.locator('[contenteditable="true"][role="textbox"]').last(),
    page.locator('[contenteditable="true"]').last(),
    page.locator('textarea').last(),
  ];
  const field = await firstVisible(candidates);
  if (!field) throw new Error('Đã chọn video nhưng không tìm thấy ô mô tả Reel. Chưa đăng.');
  await field.fill(caption);
}

async function clickNextIfPresent(page: Page): Promise<void> {
  const next = await firstVisible([
    page.getByRole('button', { name: /^next$|^tiếp$/i }).last(),
    page.getByText(/^next$|^tiếp$/i).last(),
  ]);
  if (next && await next.isEnabled().catch(() => false)) {
    await next.click();
    await wait(page, 2500);
  }
}

export async function postVideoToFacebookPage(
  videoPath: string,
  metadata: VideoMetadata
): Promise<{ id: string; url?: string; status: 'PUBLISHED' | 'SUBMITTED'; message?: string }> {
  const context = await chromium.launchPersistentContext(config.facebookProfileDir, {
    headless: false,
    viewport: null,
    args: ['--disable-notifications'],
  });

  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(reelsTabUrl(config.facebookPageUrl()), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await wait(page, 4000);

    const startText = await bodyText(page);
    if (/login|checkpoint|two_step/i.test(page.url()) || !startText.includes(config.facebookPageName) || !/manage page|quản lý trang/i.test(startText)) {
      throw new Error(`Không xác nhận được Page ${config.facebookPageName}. Hãy chuyển sang danh tính Page trong Facebook trước khi chạy lại; publisher không tự switch profile.`);
    }

    // The current Page UI exposes Reel creation on the Reels tab as a
    // top-right link labelled "Create reel" (not a button named exactly "Reel").
    // Navigate to that tab above, then click only this dedicated Reel action.
    const reelAction = await firstVisible([
      page.getByRole('link', { name: /^(create reel|create a reel|tạo thước phim)$/i }),
      page.getByRole('button', { name: /^(create reel|create a reel|tạo thước phim)$/i }),
      page.getByText(/^(create reel|create a reel|tạo thước phim)$/i),
    ]);
    if (!reelAction) {
      const excerpt = (await bodyText(page)).slice(-2200).replace(/\s+/g, ' ');
      throw new Error(`Không tìm thấy nút Create reel trên tab Reels của Page. Không chuyển sang đăng bài thường. URL: ${page.url()}. Nội dung cuối trang: ${excerpt}`);
    }
    await reelAction.scrollIntoViewIfNeeded().catch(() => {});
    // Some Facebook Page layouts open the native Windows file picker
    // immediately when the Reel tile is clicked. Listen before clicking.
    const reelChooserPromise = page.waitForEvent('filechooser', { timeout: 4000 }).catch(() => null);
    await reelAction.click({ timeout: 15000 });
    const reelChooser = await reelChooserPromise;

    let videoSelectedFromReelTile = false;
    if (reelChooser) {
      // Send the Drive-downloaded file directly to Chromium. No manual
      // browsing in the Windows ADMIN folder is required.
      await reelChooser.setFiles(videoPath);
      videoSelectedFromReelTile = true;
      await wait(page, 8000);
    }

    // Facebook may navigate to /reels/create, or keep profile.php and show
    // the Reel editor as an overlay after the selected file is attached.
    let editorText = await bodyText(page);
    let isReelEditor = /reels\/create/i.test(page.url()) ||
      /describe your reel|mô tả thước phim|add video|thêm video|select video|chọn video/i.test(editorText);

    if (!isReelEditor && !videoSelectedFromReelTile) {
      try {
        await page.getByText(/describe your reel|mô tả thước phim|add video|thêm video/i).first().waitFor({
          state: 'visible',
          timeout: 15000,
        });
        isReelEditor = true;
      } catch {
        editorText = await bodyText(page);
      }
    }

    if (!isReelEditor && !videoSelectedFromReelTile) {
      const diagnostic = editorText.slice(-1800).replace(/\s+/g, ' ');
      throw new Error(
        `Facebook chưa mở trình tạo Reel. URL: ${page.url()}. Không nhận được file chooser và không thấy giao diện Reel. ${diagnostic}`
      );
    }

    // The Page identity was confirmed immediately before clicking Reel.
    // Facebook can hide the Page name in its editor overlay, so don't fail
    // merely because the label is absent after navigation.
    if (!videoSelectedFromReelTile) {
      await setVideoFile(page, videoPath);
    } else {
      await wait(page, 5000);
    }
    const caption = buildFacebookCaption(metadata);
    await fillReelCaption(page, caption);
    await clickNextIfPresent(page);

    const finalText = await bodyText(page);
    if (!finalText.includes(config.facebookPageName)) {
      throw new Error('Không xác nhận được danh tính Page ở bước chia sẻ Reel. Chưa bấm đăng.');
    }

    const share = await firstVisible([
      page.getByRole('button', { name: /^(share|publish|post|chia sẻ|đăng)$/i }).last(),
      page.getByText(/^(share|publish|post|chia sẻ|đăng)$/i).last(),
    ]);
    if (!share || !await share.isEnabled().catch(() => false)) {
      throw new Error('Không tìm thấy nút Share/Publish khả dụng ở bước cuối của Reel. Chưa đăng.');
    }

    await share.click({ timeout: 15000 });

    // Facebook often accepts a Reel first, then processes/publishes it in the
    // background. The toast may only say it will notify us when published.
    // Treat that as SUBMITTED (not FAILED), so the next run cannot duplicate it.
    await wait(page, 12000);
    const after = await bodyText(page);
    const published = /reel published|your reel was published|reel shared|your reel was shared|thước phim đã đăng|đã chia sẻ thước phim/i.test(after);
    const processing = /we.?re letting you know when your video is published|we.?ll let you know when your video is published|your reel is being processed|processing your reel|đang xử lý thước phim|sẽ thông báo khi video được đăng|video đang được xử lý/i.test(after);

    if (published) {
      return { id: `fb-reel-${Date.now()}`, status: 'PUBLISHED' };
    }

    // Even if the toast wording changes or disappears, the Share click has
    // already been sent. Do not automatically retry an ambiguous submission.
    return {
      id: `fb-reel-submitted-${Date.now()}`,
      status: 'SUBMITTED',
      message: processing
        ? 'Facebook đã nhận Reel và đang xử lý; sẽ xuất bản sau.'
        : 'Đã bấm Share. Facebook chưa hiển thị xác nhận cuối; cần kiểm tra Page thủ công, không tự đăng lại.'
    };
  } finally {
    await context.close();
  }
}
