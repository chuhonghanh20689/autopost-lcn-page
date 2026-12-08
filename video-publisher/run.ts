const mode = process.argv[2] || 'publish';
if (mode !== 'dry-run' && mode !== 'publish') {
  throw new Error('Dùng: run.ts [publish|dry-run]');
}

// Default to real publishing. Use `dry-run` explicitly when you only want to test.
process.env.VIDEO_PUBLISH_DRY_RUN = mode === 'dry-run' ? 'true' : 'false';

import('./publish').catch((error) => {
  console.error('❌ Video publisher gặp lỗi:', error);
  process.exitCode = 1;
});
