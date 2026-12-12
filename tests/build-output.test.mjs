import test from 'node:test';
import assert from 'node:assert/strict';
import viteConfig from '../vite.config.mjs';

test('only the client owns public files and release builds omit source maps by default', t => {
  const prior = process.env.ABCARS_BUILD_SOURCEMAPS;
  t.after(() => {
    if (prior === undefined) delete process.env.ABCARS_BUILD_SOURCEMAPS;
    else process.env.ABCARS_BUILD_SOURCEMAPS = prior;
  });
  const build = isSsrBuild => viteConfig({ command:'build', mode:'production', isSsrBuild }).build;
  delete process.env.ABCARS_BUILD_SOURCEMAPS;
  assert.equal(build(false).copyPublicDir, true);
  assert.equal(build(true).copyPublicDir, false);
  assert.equal(build(false).sourcemap, false);
  assert.equal(build(true).sourcemap, false);
  process.env.ABCARS_BUILD_SOURCEMAPS = '1';
  assert.equal(build(false).sourcemap, true);
});
