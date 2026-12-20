import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(__dirname, '..');
const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const steps: Array<{ label: string; file: string; args: string[]; env?: Record<string, string> }> = [
  { label: 'TIKTOK', file: path.join(root, 'tiktok-publisher', 'run.ts'), args: ['dry-run'] },
  { label: 'FACEBOOK + YOUTUBE + PINTEREST', file: path.join(root, 'video-publisher', 'run.ts'), args: ['dry-run'], env: { VIDEO_PUBLISH_DRY_RUN: 'true' } },
];
let failed = false;
console.log('============================================================');
console.log('LOVE COATED NAIL · UNIFIED DRY RUN (4 PLATFORMS)');
console.log('Không upload · Không schedule · Không publish · Không ghi tracker');
console.log('============================================================');
for (const step of steps) {
  console.log(`\n---------------- ${step.label} ----------------`);
  const result = spawnSync(process.execPath, [tsxCli, step.file, ...step.args], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, ...(step.env || {}) },
    windowsHide: true,
  });
  if (result.error) {
    failed = true;
    console.error(`❌ ${step.label}: ${result.error.message}`);
  } else if (result.status !== 0) {
    failed = true;
    console.error(`❌ ${step.label}: exit code ${result.status}`);
  }
}
console.log('\n============================================================');
console.log(failed ? 'DRY RUN FINISHED WITH ERRORS' : 'DRY RUN FINISHED · NO LIVE ACTIONS PERFORMED');
console.log('============================================================');
if (failed) process.exitCode = 1;
