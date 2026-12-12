// Both sources are useful independently. Keep going after a failure, but let
// systemd know if either refresh failed.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

for (const script of ['update-country-ranges.mjs', 'update-datacenter-ranges.mjs']) {
  const file = fileURLToPath(new URL(script, import.meta.url));
  const result = spawnSync(process.execPath, [file], { stdio: 'inherit' });
  if (result.status !== 0) {
    console.error(`[ranges] ${script} failed:`, result.error || result.signal || result.status);
    process.exitCode = 1;
  }
}
