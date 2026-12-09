'use strict';

const { randomUUID } = require('node:crypto');
const vscode = require('vscode');
const { t } = require('../i18n');
const { editableFileSide, repositoryVersion } = require('../git/selectedChanges');
const { regularMode, safeWorktreeFile } = require('../git/worktreePaths');
const { BranchError, isOid } = require('../util/format');
const { mapSourceLine } = require('./sourcePosition');

const SCHEME = 'git-branch-history';
const MAX_RECENT = 40;

class HistoryDocuments {
  constructor() {
    this.documents = new Map();
    this.diffSources = new Map();
    this.pending = new Set();
    this.tabs = vscode.window.tabGroups?.onDidChangeTabs(() => this.prune());
  }

  provideTextDocumentContent(uri) {
    return this.documents.get(uri.toString()) ?? t('history.expiredSnapshot');
  }

  add(side, fallback, text) {
    const file = (side?.path || fallback).split('/').at(-1).replace(/[\u0000-\u001f\\]/g, '_');
    const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${randomUUID()}/${file || t('history.snapshotName')}` });
    this.documents.set(uri.toString(), text);
    return uri;
  }

  prune() {
    const protectedKeys = new Set(this.pending);
    for (const group of vscode.window.tabGroups?.all ?? []) {
      for (const { input } of group.tabs) {
        for (const uri of [input?.uri, input?.original, input?.modified]) {
          if (uri?.scheme === SCHEME) protectedKeys.add(uri.toString());
        }
      }
    }
    let recent = this.documents.size;
    for (const key of protectedKeys) if (this.documents.has(key)) recent--;
    for (const key of this.documents.keys()) {
      if (recent <= MAX_RECENT) break;
      if (!protectedKeys.has(key)) { this.documents.delete(key); recent--; }
    }
    for (const [key, source] of this.diffSources) {
      if (!this.documents.has(key) || !this.documents.has(source.original)) this.diffSources.delete(key);
    }
  }

  async show(snapshots, open) {
    for (const uri of snapshots) this.pending.add(uri.toString());
    try { return await open(); }
    finally {
      for (const uri of snapshots) this.pending.delete(uri.toString());
      this.prune();
    }
  }

  async open(repo, change, signal, isCurrent) {
    const read = (side, working) => {
      if (side?.mode === '160000') return isOid(side.oid) && /[1-9a-f]/.test(side.oid)
        ? t('history.submoduleCommit', { oid: side.oid }) : t('history.submoduleCommitUnknown');
      return working ? repo.reads.workingBlob(change, signal) : repo.reads.blob(side, signal);
    };
    const [before, after] = await Promise.all([
      read(change.old, change.worktreeBefore), read(change.new, change.workingTree && !change.worktreeBefore)
    ]);
    if (!isCurrent()) return;
    await this.openTextDiff(change.path, change.caption, { side: change.old, text: before }, { side: change.new, text: after }, { repo, change });
  }

  async openTextDiff(file, caption, before, after, source) {
    const left = this.add(before.side, file, before.text);
    const right = this.add(after.side, file, after.text);
    if (source) this.diffSources.set(right.toString(), { ...source, original: left.toString() });
    const pathLabel = before.side?.path && before.side.path !== file ? `${before.side.path} → ${file}` : file;
    await this.show([left, right], () => vscode.commands.executeCommand('vscode.diff', left, right, `${pathLabel} · ${caption}`, { preview: true }));
  }

  async openPatch(file, oid, patch) {
    const uri = this.add(undefined, `${file}.${oid}.diff`, patch);
    await this.show([uri], () => vscode.window.showTextDocument(uri, { preview: true }));
  }

  async editDiffSource(isOpenRepository) {
    const activeInput = () => vscode.window.tabGroups.activeTabGroup.activeTab?.input;
    const input = activeInput();
    if (!(input instanceof vscode.TabInputTextDiff)) return;
    const source = this.diffSources.get(input.modified.toString());
    if (!source || source.original !== input.original.toString()) return;
    const { repo, change } = source;
    const editor = vscode.window.activeTextEditor;
    const activeKey = editor?.document.uri.toString();
    const text = activeKey === source.original || activeKey === input.modified.toString() ? this.documents.get(activeKey) : undefined;
    const cursor = text === undefined ? undefined : { text, position: editor.selection.active };
    const guard = () => {
      const current = activeInput();
      if (!vscode.workspace.isTrusted || !isOpenRepository(repo) || !(current instanceof vscode.TabInputTextDiff) ||
          current.original.toString() !== source.original || current.modified.toString() !== input.modified.toString()) {
        throw new BranchError(t('history.staleAction'));
      }
    };
    guard();
    await this.openSource(repo, change, guard, cursor);
  }

  async openSource(repo, change, guard, cursor) {
    const side = editableFileSide(change);
    if (!regularMode(side?.mode)) throw new BranchError(t('git.worktreeNotRegular'));
    const { parts } = await safeWorktreeFile(repo.root.fsPath, side.pathKey);
    guard();
    const uri = vscode.Uri.joinPath(repo.root, ...parts);
    const document = await vscode.workspace.openTextDocument(uri);
    await safeWorktreeFile(repo.root.fsPath, side.pathKey);
    guard();
    const options = { preview: true };
    if (cursor) {
      const { line, character } = cursor.position;
      const mapped = mapSourceLine(cursor.text, document.getText(), line);
      const position = document.validatePosition(new vscode.Position(mapped, character));
      options.selection = new vscode.Range(position, position);
    }
    await vscode.window.showTextDocument(document, options);
  }

  async openVersion(repo, change, guard) {
    const side = repositoryVersion(change);
    if (!side || side.mode === '160000') throw new BranchError(t('history.noRepositoryVersion'));
    const text = await repo.reads.blob(side);
    guard();
    const uri = this.add(side, change.path, text);
    await this.show([uri], () => vscode.window.showTextDocument(uri, { preview: true }));
  }

  dispose() { this.tabs?.dispose(); this.pending.clear(); this.documents.clear(); this.diffSources.clear(); }
}

module.exports = { HistoryDocuments, SCHEME };
