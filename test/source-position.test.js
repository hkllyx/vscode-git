'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { mapSourceLine } = require('../src/panel/sourcePosition');

test('maps positions across separate insertions and deletions and accepts CRLF', () => {
  const original = 'first\na\nb\nc\nd\nlast';
  const source = 'first\r\ninsert\r\na\r\nb\r\nd\r\nlast\r\nextra';
  assert.deepEqual([0, 1, 2, 3, 4, 5].map(line => mapSourceLine(original, source, line)), [0, 2, 3, 4, 4, 5]);
  assert.equal(mapSourceLine('one\ntwo', 'one\nadded\ntwo', 1), 2);
  assert.equal(mapSourceLine('one\ntwo', 'one\n', 1), 1);
});

test('keeps unchanged anchors even beyond the edit budget and falls back in rewritten blocks', () => {
  const before = 'top\n' + 'old\n'.repeat(150) + 'end';
  const after = 'top\n' + 'new\n'.repeat(80) + 'end';
  assert.equal(mapSourceLine(before, after, 151), 81);
  assert.equal(mapSourceLine(before, after, 95), 81);
  assert.equal(mapSourceLine('test', 'x'.repeat(1024 * 1024 + 1), 0), 0);
});
