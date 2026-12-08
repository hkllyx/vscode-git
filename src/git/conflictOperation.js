'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { t } = require('../i18n');
const { BranchError } = require('../util/format');
const { sameHead } = require('./refs');

const OPERATIONS = {
  'rebase-merge': ['rebase', 'rebase-merge/stopped-sha'],
  'rebase-apply': ['rebase', 'rebase-apply/original-commit'],
  MERGE_HEAD: ['merge', 'MERGE_HEAD'],
  CHERRY_PICK_HEAD: ['cherry-pick', 'CHERRY_PICK_HEAD'],
  REVERT_HEAD: ['revert', 'REVERT_HEAD']
};

async function marker(gitDir, name) {
  try { return await fs.readFile(path.join(gitDir, name), 'utf8'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return undefined; }
}

class ConflictOperation {
  constructor(client, reads, gitDir) {
    Object.assign(this, { client, reads, gitDir });
  }

  async state() {
    const work = await this.reads.workingState(this.gitDir);
    const op = OPERATIONS[work.operation];
    // rebase-apply is also used by git am.
    if (work.operation === 'rebase-apply' && await marker(this.gitDir, 'rebase-apply/applying') !== undefined) return undefined;
    if (!op) return undefined;
    const [kind, identityFile] = op;
    const identity = await marker(this.gitDir, identityFile);
    const files = new Map();
    if (work.conflicted) {
      const entries = await this.client.buffer(['ls-files', '--unmerged', '-z']);
      for (const entry of entries.toString('utf8').split('\0')) {
        if (!entry) continue;
        const tab = entry.indexOf('\t');
        const file = entry.slice(tab + 1);
        const [mode, , stage] = entry.slice(0, tab).split(' ');
        if (!files.has(file)) files.set(file, {});
        files.get(file)[stage] = mode;
      }
    }
    return { kind, identity, head: work.head, operation: work.operation, conflicted: work.conflicted || files.size > 0,
      files: [...files].map(([file, modes]) => ({ file, native: /^100/.test(modes[2]) && /^100/.test(modes[3]) })) };
  }

  async verify(expected) {
    const current = await this.state();
    if (!current || current.operation !== expected.operation || current.identity !== expected.identity ||
        !sameHead(current.head, expected.head)) throw new BranchError(t('git.conflictOperationChanged'));
    return current;
  }

  async continue(expected, checkEditors) {
    const current = await this.verify(expected);
    if (current.conflicted) throw new BranchError(t('git.conflictUnmerged'));
    checkEditors?.();
    try {
      await this.client.text(['-c', 'submodule.recurse=false', '-c', 'rerere.enabled=false', '-c', 'rebase.updateRefs=false',
        '-c', 'merge.directoryRenames=false', current.kind, '--continue'], { write: true, offline: true, acceptEditorMessage: true });
    } catch (error) {
      const next = await this.state();
      if (!next?.conflicted || next.kind !== current.kind) throw error;
      return { conflict: true, warning: true, message: t('git.conflictPausedAgain') };
    }
    return { message: t('git.conflictContinued') };
  }
}

module.exports = { ConflictOperation };
