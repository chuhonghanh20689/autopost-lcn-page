const mode = process.argv[2] || 'dry-run';
if (mode !== 'dry-run' && mode !== 'publish') throw new Error('Dùng: run.ts dry-run|publish');
process.env.VIDEO_PUBLISH_DRY_RUN = mode === 'dry-run' ? 'true' : 'false';
import('./publish');
