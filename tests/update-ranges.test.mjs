import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, copyFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('ranges attempts both updates and reports failure of either source', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ranges-test-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  const main = join(dir, 'update-ranges.mjs');
  copyFileSync(new URL('../scripts/update-ranges.mjs', import.meta.url), main);
  for (const [country, datacenter] of [[0,0],[1,0],[0,1],[1,1]]) {
    for (const [name, code] of Object.entries({country, datacenter})) {
      writeFileSync(join(dir, `update-${name}-ranges.mjs`), `console.log('${name}'); process.exitCode = ${code};`);
    }
    const result = spawnSync(process.execPath, [main], { encoding:'utf8' });
    assert.equal(result.status, country || datacenter);
    assert.deepEqual(result.stdout.trim().split(/\s+/), ['country','datacenter']);
  }
});
