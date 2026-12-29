import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { isInside } from './paths.ts';

test('isInside accepts nested paths with native separators and rejects everything else', () => {
  const root = resolve('cache', 'research');
  assert.equal(isInside(root, resolve(join(root, 'topic-1'))), true);
  assert.equal(isInside(root, resolve(join(root, 'repo', 'src', 'main.py'))), true);
  assert.equal(isInside(root, root), false);
  assert.equal(isInside(root, resolve(join(root, '..', 'other'))), false);
  assert.equal(isInside(root, resolve(`${root}-sibling`, 'file')), false);
});
