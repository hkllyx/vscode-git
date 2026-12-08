'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('../test-support/gitFixture');

for (const kind of ['merge', 'rebase', 'cherry-pick', 'revert']) {
  test(`resolve and explicitly continue ${kind} without automatic staging`, async t => {
    const f = await fixture(t);
    const repo = await f.repo(kind);
    const file = 'with space.txt';
    await repo.commit('base', { [file]: 'base\n' });
    await repo.git('switch', '-c', 'topic');
    const topic = await repo.commit('topic', { [file]: 'topic\n' });
    await repo.git('switch', 'main');
    const main = await repo.commit('main', { [file]: 'main\n' });
    let args;
    if (kind === 'revert') {
      await repo.commit('later', { [file]: 'later\n' });
      args = ['revert', '--no-edit', main];
    } else if (kind === 'rebase') {
      await repo.git('switch', 'topic');
      args = ['rebase', 'main'];
    } else args = [kind, '--no-edit', topic];
    await assert.rejects(repo.git(...args));
    const conflicts = repo.actions.conflicts;
    const before = await conflicts.state();
    assert.equal(before.kind, kind);
    assert.deepEqual(before.files, [{ file, native: true }]);
    await repo.write(file, 'resolved\n');
    await assert.rejects(conflicts.continue(before), /Unmerged files remain/);
    assert.equal(await repo.head(), before.head.oid);
    await repo.git('add', '--', file);
    await assert.rejects(conflicts.continue({ ...before, identity: 'other' }), /no matching paused/);
    assert.equal((await conflicts.state()).conflicted, false);
    assert.match((await conflicts.continue(before)).message, /continued successfully/);
    assert.equal(await conflicts.state(), undefined);
    assert.equal(await repo.read(file), 'resolved\n');
  });
}

test('a later rebase conflict produces a new paused state', async t => {
  const f = await fixture(t);
  const repo = await f.repo('two-rounds');
  await repo.commit('base', { 'a.txt': 'base\n', 'b.txt': 'base\n' });
  await repo.git('switch', '-c', 'topic');
  await repo.commit('topic a', { 'a.txt': 'topic\n' });
  await repo.commit('topic b', { 'b.txt': 'topic\n' });
  await repo.git('switch', 'main');
  await repo.commit('main', { 'a.txt': 'main\n', 'b.txt': 'main\n' });
  await repo.git('switch', 'topic');
  await assert.rejects(repo.git('rebase', 'main'));
  const conflicts = repo.actions.conflicts;
  const first = await conflicts.state();
  assert.deepEqual(first.files.map(file => file.file), ['a.txt']);
  await repo.write('a.txt', 'resolved\n');
  await repo.git('add', '--', 'a.txt');
  assert.equal((await conflicts.continue(first)).conflict, true);
  const second = await conflicts.state();
  assert.deepEqual(second.files.map(file => file.file), ['b.txt']);
  await assert.rejects(conflicts.continue(first), /no matching paused/);
  await repo.write('b.txt', 'resolved\n');
  await repo.git('add', '--', 'b.txt');
  await conflicts.continue(second);
  assert.equal(await conflicts.state(), undefined);
});
