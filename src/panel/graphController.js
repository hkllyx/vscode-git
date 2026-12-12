'use strict';

const { randomBytes } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');
const { comparisonGroups } = require('../../media/historyRows');
const { historyMessages, locale, t } = require('../i18n');
const { GraphLayout } = require('../graph/layout');
const { BranchView } = require('./branchView');
const { readFileIconTheme } = require('./fileIconTheme');
const { HEADS, sameHead } = require('../git/refs');
const { ALL, MAX_SELECTION, WORKTREE, HistorySelection, historyTarget, resolveComparisonEndpoint, comparisonRef, combineChanges, mapWithLimit } = require('./historyState');
const { selectedFileKeys, restoreFileKeys } = require('./fileSelection');
const { editableFileSide, repositoryVersion, canApply, MAX_PATCH_FILES } = require('../git/selectedChanges');
const { regularMode, safeWorktreeFile } = require('../git/worktreePaths');
const { BranchError, errorText, shortOid } = require('../util/format');
const { normalizeHistoryFilter } = require('../git/historySearch');

const FILE_LAYOUT = 'git-branch.filesLayout';
const COMPARISON_SIDES = ['left', 'right'];

const HTML_ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const escapeHtml = value => value.replace(/[&<>"']/g, char => HTML_ENTITIES[char]);
const htmlText = key => escapeHtml(t(key));

function toolbarButton(id, icon, key, attributes = '') {
  const label = htmlText(key);
  return `<button id="${id}" class="toolbar-action" type="button" aria-label="${label}" title="${label}"${attributes ? ` ${attributes}` : ''}><span class="codicon codicon-${icon}" aria-hidden="true"></span><span class="icon-label">${label}</span></button>`;
}

function reverseWorktreeChange(file) {
  const { old, new: next, status } = file;
  const { path, pathKey } = old || next;
  return { ...file, old: next, new: old, path, pathKey,
    status: status === 'A' ? 'D' : status === 'D' ? 'A' : status, worktreeBefore: true };
}

function installedCodiconFont(appRoot) {
  if (!appRoot) return '';
  // Webviews do not inherit the workbench font. Read only the installed Codicon font,
  // without exposing the installation directory as a Webview resource root.
  for (const relative of ['out/media/codicon.ttf', 'out/vs/base/browser/ui/codicons/codicon/codicon.ttf']) {
    try { return readFileSync(path.join(appRoot, relative)).toString('base64'); }
    catch { /* The layout varies by VS Code version. */ }
  }
  // Some builds ship Codicons in the built-in Simple Browser stylesheet instead.
  try {
    const css = readFileSync(path.join(appRoot, 'extensions/simple-browser/media/codicon.css'), 'utf8');
    return /url\(["']?data:font\/ttf;base64,([A-Za-z0-9+/]+=*)["']?\)/.exec(css)?.[1] ?? '';
  } catch { return ''; }
}

class GraphController {
  constructor(context, registry, documents, ui) {
    this.context = context;
    this.registry = registry;
    this.documents = documents;
    this.ui = ui;
    this.branches = new BranchView(registry, context.workspaceState);
    this.range = 'HEAD';
    this.filter = null;
    this.collapsedGroups = new Set();
    this.generation = 0;
    this.selectionRevision = 0;
    this.requests = new Map();
    this.viewSubs = [];
    this.changeId = 0;
    this.fileSelection = { commit: new Set(), snapshot: new Set() };
    this.filesLayout = context.workspaceState?.get(FILE_LAYOUT) === 'list' ? 'list' : 'tree';
    this.registrySub = registry.onChange(() => this.repoChanged());
    this.reset();
    this.repoChanged();
  }

  get visible() { return Boolean(this.view?.visible && this.ready); }
  get canRead() { return Boolean(this.visible && this.repo?.snapshot && !this.repo.error); }

  resolveWebviewView(view) {
    this.releaseView();
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    this.viewSubs.push(
      view.webview.onDidReceiveMessage(message => {
        if (this.view === view) void this.onMessage(message).catch(error => this.ui.report(error, this.repo));
      }),
      view.onDidChangeVisibility(() => { if (this.visible) this.resume(); else this.pause(); }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('workbench.iconTheme')) this.syncFileIcons(true);
        if (['explorer.compactFolders', 'workbench.tree.indent', 'workbench.tree.renderIndentGuides',
          'editor.accessibilitySupport', 'files.associations'].some(key => event.affectsConfiguration(key))) {
          this.send('fileTreeOptions', this.fileTreeOptions());
        }
      }),
      vscode.extensions.onDidChange(() => this.syncFileIcons(true)),
      view.onDidDispose(() => { if (this.view === view) this.releaseView(); })
    );
    view.webview.html = this.html(view.webview, media);
  }

  syncFileIcons(invalidate = false) {
    if (invalidate) this.fileIconThemeId = undefined;
    if (!this.visible) return;
    const id = vscode.workspace.getConfiguration('workbench').get('iconTheme', 'vs-seti');
    if (id === this.fileIconThemeId) return;
    const { webview } = this.view;
    const { roots, theme } = readFileIconTheme(id, vscode.extensions.all, file => webview.asWebviewUri(vscode.Uri.file(file)).toString());
    webview.options = { ...webview.options, localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, 'media'),
      ...Array.from(roots, directory => vscode.Uri.file(directory))] };
    this.fileIconThemeId = id;
    this.send('fileIcons', theme);
  }

  async show() {
    if (this.view) this.view.show(false);
    else await vscode.commands.executeCommand('git-branch.log.focus');
  }

  releaseView() {
    this.ready = false;
    this.view = undefined;
    for (const subscription of this.viewSubs.splice(0)) subscription.dispose();
    this.cancelEndpointPick();
    this.pause();
  }

  dispose() { this.releaseView(); this.registrySub.dispose(); }

  send(type, payload) {
    if (!this.visible) return;
    void Promise.resolve(this.view.webview.postMessage({ type, generation: this.generation, repoId: this.repo?.id, payload })).catch(() => {});
  }

  start(kind) {
    this.cancel(kind);
    const request = new AbortController();
    this.requests.set(kind, request);
    return request;
  }

  active(kind, request) { return this.requests.get(kind) === request && !request.signal.aborted; }

  cancel(kind) {
    this.requests.get(kind)?.abort();
    this.requests.delete(kind);
  }

  pause(except) {
    for (const kind of this.requests.keys()) {
      if (kind !== except && !(except === 'comparison' && kind === 'worktree')) this.cancel(kind);
    }
    this.finishEdit();
    this.cancelPanelSelection();
  }

  askPanelSelection(packet, submit, preview) {
    if (!this.visible) return Promise.resolve();
    this.cancelPanelSelection();
    packet = { ...packet, id: randomBytes(16).toString('hex') };
    return new Promise(resolve => {
      this.panelSelection = { packet, submit, preview, resolve };
      this.send('panelSelection', packet);
    });
  }

  cancelPanelSelection(anchor) {
    const selection = this.panelSelection;
    if (selection && (anchor === undefined || selection.packet.anchor === anchor)) this.finishPanelSelection(selection);
  }

  finishPanelSelection(selection, value) {
    if (selection !== this.panelSelection) return;
    this.panelSelection = undefined;
    this.cancel('panelPreview');
    this.send('panelSelection', null);
    selection.resolve(value);
  }

  finishEdit(value) {
    const previous = this.editPrompt;
    if (!previous) return;
    this.editPrompt = undefined;
    previous.resolve(value);
    this.send('editPrompt', null);
  }

  reset(keepSelection = false, keepSnapshot = false) {
    // Commit filters do not change the pinned endpoints or their file diff.
    this.pause(keepSnapshot ? 'comparison' : undefined);
    this.generation++;
    this.keepSnapshot = keepSnapshot;
    this.restore = keepSelection ? this.restore ?? this.selection?.asPacket() : undefined;
    this.selection = new HistorySelection();
    this.rows = [];
    this.known = new Map();
    this.layout = new GraphLayout();
    this.sideLayouts = { left: new GraphLayout(), right: new GraphLayout() };
    this.comparisonTopology = undefined;
    this.hasMore = true;
    this.pageLoaded = false;
    this.historyWorktreeVersion = undefined;
    this.scanned = 0;
    this.comparisonPages = { left: { scanned: 0, hasMore: true }, right: { scanned: 0, hasMore: true } };
    this.pageError = undefined;
    this.selectionFiles = new Map();
    this.pendingCommitFileKeys = undefined;
    this.fileSelection.commit.clear();
    this.selectionPacket = undefined;
    if (!keepSnapshot) {
      this.worktreeSnapshot = undefined;
      this.comparisonFacts = undefined;
      this.comparisonWorktreeVersion = undefined;
      this.snapshotFiles = new Map();
      this.fileSelection.snapshot.clear();
      this.comparePacket = undefined;
    }
    this.sendReset();
    if (this.canRead) void this.loadPage();
    if (this.canRead && this.comparison && (!this.comparePacket || this.comparePacket.loading)) void this.loadComparison();
  }

  repoChanged() {
    const next = this.registry.active;
    if (next !== this.repo) {
      this.cancelEndpointPick();
      this.repo = next;
      this.unavailable = !next?.snapshot || Boolean(next.error);
      this.comparison = undefined;
      this.collapsedGroups.clear();
      this.range = 'HEAD';
      this.filter = null;
      this.target = next?.snapshot ? historyTarget(next.snapshot, this.range, this.registry.showTags) : undefined;
      this.reset();
      return;
    }
    if (!next?.snapshot || next.error) {
      this.cancelEndpointPick();
      this.pause();
      this.unavailable = true;
      this.sendReset();
      return;
    }
    const recovered = this.unavailable;
    this.unavailable = false;
    const previous = this.target;
    this.target = historyTarget(next.snapshot, this.range, this.registry.showTags);
    this.range = this.target.range;
    if ((!this.comparison && previous?.key !== this.target.key) || (this.comparison && previous?.shallow !== this.target.shallow)) {
      this.reset(previous?.range === this.target.range);
    } else if (recovered) this.resume();
    else {
      this.send('meta', this.meta());
      void this.syncHistoryWorktree();
    }
  }

  setRange(repo, range) {
    if (this.repo !== repo || !repo.snapshot) throw new BranchError(t('repo.switchedOrLoading'));
    const target = historyTarget(repo.snapshot, range, this.registry.showTags);
    if (this.comparison || this.endpointPick || target.range !== this.range) {
      this.cancelEndpointPick();
      this.target = target;
      this.range = target.range;
      this.comparison = undefined;
      this.collapsedGroups.clear();
      this.reset();
    }
    this.send('showHistoryPane');
  }

  setFilter(value) {
    if (this.comparison || this.endpointPick) return;
    const next = normalizeHistoryFilter(value);
    if (JSON.stringify(next) === JSON.stringify(this.filter)) return;
    this.filter = next;
    this.reset();
  }

  async suggestHistoryPaths({ id, query }) {
    if (!this.canRead || this.comparison || this.endpointPick || !Number.isSafeInteger(id)) return;
    this.cancel('historyPaths');
    const oid = this.target?.range === ALL ? this.repo.snapshot.head.oid : this.target?.tips?.[0];
    if (!oid || typeof query !== 'string' || !query.trim() || query.length > 4096) return;
    const request = this.start('historyPaths');
    let paths = [];
    try { paths = await this.repo.reads.historyPathSuggestions(oid, query, { signal: request.signal }); }
    catch { /* Suggestions are optional; typed historical paths remain usable. */ }
    if (this.active('historyPaths', request)) {
      this.requests.delete('historyPaths');
      this.send('historyPaths', { id, paths });
    }
  }

  toggleComparisonGroup(side) {
    if (!this.comparison || (side !== 'left' && side !== 'right') || this.comparePacket?.counts?.[side] === 0) return;
    if (this.collapsedGroups.delete(side)) {
      this.send('groupVisibility', [...this.collapsedGroups]);
      return;
    }
    this.collapsedGroups.add(side);
    this.send('groupVisibility', [...this.collapsedGroups]);
    // Hidden commits must not be included in selection-based operations on visible rows.
    if (this.selection.retain(oid => this.known.get(oid)?.side !== side)) return this.loadSelection();
  }

  cancelEndpointPick() {
    const previous = this.endpointPick;
    this.endpointPick = undefined;
    previous?.abort();
  }

  async pickComparisonEndpoint(side) {
    const { repo, comparison } = this;
    if (!comparison || !this.canRead || this.endpointPick) return;
    const pick = this.endpointPick = new AbortController();
    const { signal } = pick;
    const current = comparisonRef(comparison[side]);
    const peer = comparison[side === 'left' ? 'right' : 'left'];
    const exclude = comparisonRef(peer);
    this.send('meta', this.meta());
    try {
      const ref = await this.ui.pickComparisonRef(repo, side, { exclude, current, signal, anchor: side === 'left' ? 'range' : 'target' });
      if (signal.aborted || !ref || ref === current || ref === exclude) return;
      const endpoint = await resolveComparisonEndpoint(repo, ref);
      const left = side === 'left' ? endpoint : peer;
      const right = side === 'right' ? endpoint : peer;
      if (!signal.aborted) this.compare(repo, left, right);
    } catch (error) {
      if (!signal.aborted) throw error;
    } finally {
      if (this.endpointPick === pick) {
        this.endpointPick = undefined;
        this.send('meta', this.meta());
      }
    }
  }

  compare(repo, left, right) {
    if (this.repo !== repo) throw new BranchError(t('repo.switched'));
    this.cancelEndpointPick();
    this.comparison = { left, right };
    this.collapsedGroups.clear();
    this.reset();
    this.send('showHistoryPane');
  }

  async compareWorktree(repo, left, check) {
    const right = await resolveComparisonEndpoint(repo, WORKTREE);
    check?.();
    this.compare(repo, left, right);
  }

  async recompare() {
    const { repo, comparison, generation } = this;
    if (!repo || !comparison) return;
    const resolve = endpoint => {
      const ref = comparisonRef(endpoint);
      return ref ? resolveComparisonEndpoint(repo, ref) : endpoint;
    };
    const [left, right] = await Promise.all([resolve(comparison.left), resolve(comparison.right)]);
    if (repo !== this.repo || comparison !== this.comparison || generation !== this.generation || this.endpointPick) return;
    this.comparison = { left, right };
    this.reset(true);
  }

  exitComparison() {
    this.cancelEndpointPick();
    if (!this.comparison) return;
    this.comparison = undefined;
    this.collapsedGroups.clear();
    this.reset();
  }

  async setBranchFavorite(node, favorite) {
    if (await this.branches.setFavorite(node, favorite)) this.send('branches', this.branches.packet());
  }

  meta() {
    const { repo, comparison } = this;
    const snapshot = repo?.snapshot;
    const refs = new Map();
    for (const ref of snapshot?.allRefs ?? []) {
      if (!ref.oid || (ref.kind === 'tag' && !this.registry.showTags)) continue;
      if (!refs.has(ref.oid)) refs.set(ref.oid, []);
      const list = refs.get(ref.oid);
      const badge = { kind: ref.kind, name: ref.name, current: ref.ref === snapshot.head.ref };
      if (badge.current) list.unshift(badge); else list.push(badge);
    }
    if (snapshot?.head.oid && !snapshot.head.ref) {
      const badges = refs.get(snapshot.head.oid) || [];
      refs.set(snapshot.head.oid, [{ kind: 'head', name: 'HEAD', current: true }, ...badges]);
    }
    return {
      branches: this.branches.packet(),
      repository: repo?.name,
      range: this.target?.label || 'HEAD', rangeKey: this.range, shallow: Boolean(snapshot?.shallow), head: snapshot?.head,
      pickingEndpoint: Boolean(this.endpointPick),
      message: !repo ? this.registry.noRepositoryMessage : repo.error ? t('repo.readError', { detail: repo.error }) : !snapshot ? t('repo.reading') : undefined,
      compare: comparison ? {
        left: this.comparisonLabel(comparison.left), right: this.comparisonLabel(comparison.right),
        collapsed: [...this.collapsedGroups],
        workingTree: Boolean(comparison.left.worktree || comparison.right.worktree),
        stale: Boolean(snapshot && [comparison.left, comparison.right].some(endpoint => endpoint.worktree
          ? snapshot.head.oid !== endpoint.oid : endpoint.ref && snapshot.byRef.get(endpoint.ref)?.oid !== endpoint.oid))
      } : undefined,
      badges: [...refs]
    };
  }

  comparisonLabel(endpoint) {
    return { label: endpoint.name, oid: endpoint.oid, ...(endpoint.worktree ? { worktree: true } : {}) };
  }

  pageState() {
    const sideHasMore = this.comparison ? Object.fromEntries(COMPARISON_SIDES.map(side => [side, this.comparisonPages[side].hasMore])) : undefined;
    return { hasMore: this.hasMore, sideHasMore, loading: this.requests.has('page'), error: this.pageError,
      columns: Math.max(this.layout.columns, this.sideLayouts.left.columns, this.sideLayouts.right.columns),
      filter: this.comparison ? null : this.filter };
  }

  fileTreeOptions() {
    const root = this.repo?.root;
    const tree = vscode.workspace.getConfiguration('workbench.tree');
    const accessibility = vscode.workspace.getConfiguration('editor').get('accessibilitySupport');
    return {
      compact: accessibility !== 'on' && vscode.workspace.getConfiguration('explorer').get('compactFolders', true),
      separator: path.sep,
      indent: tree.get('indent', 8), guides: tree.get('renderIndentGuides', 'onHover'),
      rootPath: root?.fsPath.split(path.sep).join('/'),
      associations: vscode.workspace.getConfiguration('files', root).get('associations', {})
    };
  }

  sendReset() {
    this.send('reset', { meta: this.meta(), rows: this.rows, page: this.pageState(), filesLayout: this.filesLayout,
      treeOptions: this.fileTreeOptions(), keepSnapshot: this.keepSnapshot,
      selection: this.selectionPacket || { ...this.selection.asPacket(), revision: this.selectionRevision }, comparison: this.comparePacket,
      editPrompt: this.editPrompt?.packet, panelSelection: this.panelSelection?.packet });
  }

  resume() {
    this.syncFileIcons();
    this.sendReset();
    if (!this.canRead) return;
    if (!this.pageLoaded && this.hasMore && !this.pageError) void this.loadPage();
    else void this.syncHistoryWorktree();
    if (this.comparison && (!this.comparePacket || this.comparePacket.loading)) void this.loadComparison();
    if (this.pendingCommitFileKeys) void this.loadSelection(true);
    else if (this.rows.length && (!this.selectionPacket || this.selectionPacket.loading)) void this.loadSelection();
  }

  async worktreeChanges(repo, oid, version = repo.snapshot) {
    const current = this.worktreeSnapshot;
    if (current?.repo === repo && current.oid === oid && current.version === version && !current.request.signal.aborted) return current.pending;
    const request = this.start('worktree');
    const pending = Promise.resolve().then(() => repo.reads.worktreeFiles(oid, {
      signal: request.signal, detectUntrackedRenames: true
    }));
    const snapshot = this.worktreeSnapshot = { repo, oid, version, request, pending };
    try { return await pending; }
    catch (error) {
      if (this.worktreeSnapshot === snapshot) this.worktreeSnapshot = undefined;
      throw error;
    } finally {
      if (this.active('worktree', request)) this.requests.delete('worktree');
    }
  }

  async readWorktreeRow(repo, oid, version, side) {
    if (!oid) return;
    const subject = t('history.workingTreeCommit');
    const filter = !side && this.filter;
    if (filter && (filter.type !== 'message' || !subject.toLowerCase().includes(filter.value.toLowerCase()))) return;
    const changes = await this.worktreeChanges(repo, oid, version);
    // The virtual node attaches to the pinned HEAD, not to an arbitrary visible commit.
    if (changes.length) return { oid: `worktree:${oid}`, baseOid: oid, worktree: true, parents: [oid], side, subject };
  }

  async syncHistoryWorktree() {
    const { repo, target, comparison, generation } = this;
    const snapshot = repo?.snapshot;
    const side = comparison?.left.worktree ? 'left' : comparison?.right.worktree ? 'right' : undefined;
    const oid = comparison ? side && comparison[side].oid : target?.worktreeOid;
    if (!this.canRead || !oid || !this.pageLoaded || snapshot.head.oid !== oid ||
        (this.historyWorktreeVersion === snapshot && (!comparison || this.comparisonWorktreeVersion === snapshot))) return;
    if (comparison && (!this.comparisonFacts || this.requests.has('comparison'))) return;
    if (this.syncWorktreeVersion === snapshot && this.requests.has('worktreeRefresh')) return;
    this.syncWorktreeVersion = snapshot;
    const request = this.start('worktreeRefresh');
    try {
      const [row, state] = await Promise.all([
        this.readWorktreeRow(repo, oid, snapshot, side),
        comparison && this.readComparisonWorktree(repo, comparison, side, snapshot, request.signal)
      ]);
      if (!this.active('worktreeRefresh', request) || !this.canRead || this.generation !== generation || repo.snapshot !== snapshot) return;
      this.historyWorktreeVersion = snapshot;
      const refreshSelection = this.updateWorktreeRow(row);
      if (state) {
        this.comparisonWorktreeVersion = snapshot;
        this.publishComparison(comparison, this.comparisonFacts, state, true);
      }
      if (refreshSelection) void this.loadSelection(true);
    } catch (error) {
      if (this.active('worktreeRefresh', request) && this.canRead && this.generation === generation && repo.snapshot === snapshot) {
        this.historyWorktreeVersion = snapshot;
        if (comparison) this.publishComparison(comparison, this.comparisonFacts, { error: errorText(error) }, true);
      }
    } finally {
      if (this.active('worktreeRefresh', request)) this.requests.delete('worktreeRefresh');
    }
  }

  updateWorktreeRow(row) {
    const previous = this.rows[0]?.worktree ? this.rows[0] : undefined;
    const wasSelected = this.selection.selected.has(previous?.oid);
    if (Boolean(previous) !== Boolean(row)) {
      if (row) {
        this.rows.unshift(row);
        this.known.set(row.oid, row);
      } else {
        this.rows.shift();
        this.known.delete(previous.oid);
      }
      this.relayout();
      if (wasSelected) {
        this.selection.restore(this.selection.asPacket(), this.displayRows());
        this.selectionPacket = undefined;
      }
      this.sendReset();
    }
    return wasSelected;
  }

  layoutFor(row) { return this.sideLayouts[row.side] || this.layout; }

  displayRows() {
    if (!this.comparison) return this.rows;
    return comparisonGroups(this.rows, [...this.collapsedGroups]).flatMap(group => group.collapsed ? [] : group.rows);
  }

  async readComparisonPage(repo, compare, signal) {
    const cursors = this.comparisonPages;
    const sides = COMPARISON_SIDES.filter(side => cursors[side].hasMore);
    const results = await Promise.allSettled(sides.map(side => {
      const { scanned } = cursors[side];
      return repo.reads.historyPage({ compare, compareSide: side, skip: scanned, scan: scanned, signal });
    }));
    const comparisonPages = { ...cursors };
    const commits = [];
    for (const [index, result] of results.entries()) {
      if (result.status === 'rejected') throw result.reason;
      const side = sides[index];
      const page = result.value;
      commits.push(...page.commits);
      comparisonPages[side] = { scanned: page.scanned, hasMore: page.hasMore };
    }
    return { commits, comparisonPages, hasMore: COMPARISON_SIDES.some(side => comparisonPages[side].hasMore) };
  }

  async loadPage() {
    if (!this.canRead || !this.hasMore || this.requests.has('page')) return;
    const request = this.start('page');
    const { repo, comparison, target } = this;
    const snapshot = repo.snapshot;
    const first = !this.pageLoaded;
    this.pageError = undefined;
    this.send('page', this.pageState());
    try {
      const { commits, hasMore, scanned, comparisonPages } = comparison
        ? await this.readComparisonPage(repo, comparison, request.signal)
        : await repo.reads.historyPage({ tips: target?.tips, scan: this.scanned, skip: this.scanned,
          filter: this.filter, signal: request.signal });
      if (!this.active('page', request)) return;
      const rows = [];
      if (first) {
        const side = comparison?.left.worktree ? 'left' : comparison?.right.worktree ? 'right' : undefined;
        const oid = comparison ? side && comparison[side].oid : target?.worktreeOid;
        // A failed local diff must not prevent valid Git history from loading.
        const row = await this.readWorktreeRow(repo, oid, snapshot, side).catch(() => null);
        if (!this.active('page', request)) return;
        if (row) rows.push(row);
        if (row !== null) this.historyWorktreeVersion = snapshot;
      }
      if (first && hasMore && comparison) {
        // Keep the list usable if the optional topology read is too large or slow.
        const topology = await repo.reads.comparisonTopology(comparison, { signal: request.signal }).catch(() => undefined);
        if (!this.active('page', request)) return;
        this.comparisonTopology = topology;
      }
      for (const commit of commits) rows.push({ ...commit, shallowBoundary: snapshot.shallowRoots?.has(commit.oid) });
      for (const row of rows) row.graph = this.layoutFor(row).append(row, this.comparisonTopology);
      this.rows.push(...rows);
      for (const row of rows) this.known.set(row.oid, row);
      this.pageLoaded = true;
      this.hasMore = hasMore;
      if (comparisonPages) this.comparisonPages = comparisonPages;
      else this.scanned = scanned ?? this.rows.filter(row => !row.worktree).length;
      if (!hasMore && [this.layout, ...Object.values(this.sideLayouts)].some(layout => layout.byOid.size)) {
        // Parents excluded from the completed range don't reserve a lane indefinitely.
        this.relayout();
        this.sendReset();
      } else this.send('append', rows);
      if (first) {
        this.selection.restore(this.restore, this.displayRows());
        this.restore = undefined;
        void this.loadSelection();
        void this.syncHistoryWorktree();
      }
    } catch (error) {
      if (this.active('page', request)) this.pageError = errorText(error);
    } finally {
      if (this.active('page', request)) {
        this.requests.delete('page');
        this.send('page', this.pageState());
      }
    }
  }

  /** Rebuilds lane geometry, retaining unknown parents while more pages may contain them. */
  relayout() {
    this.layout = new GraphLayout();
    this.sideLayouts = { left: new GraphLayout(), right: new GraphLayout() };
    const known = this.comparisonTopology ?? (this.hasMore ? undefined : this.known);
    for (const row of this.rows) row.graph = this.layoutFor(row).append(row, known);
  }

  async readCommit(repo, oid, signal) {
    let commit = repo.commitCache.get(oid);
    if (!commit) {
      commit = await repo.reads.commit(oid, { signal });
      repo.commitCache.set(oid, commit);
    }
    return commit;
  }

  async readFiles(repo, oid, commit, signal, includeParents) {
    const grouped = includeParents && commit.parents.length > 1;
    const key = `${repo.snapshot.shallow}:${oid}`;
    const groupKey = `${key}:parents`;
    let files = repo.filesCache.get(key);
    let parentGroups = grouped ? repo.filesCache.get(groupKey) : [];
    if (grouped && (!files || !parentGroups)) {
      ({ files, parentGroups } = await repo.reads.commitFileDetails(oid, commit, { signal }, true));
      if (parentGroups.reduce((total, group) => total + group.files.length, 0) < 3000) repo.filesCache.set(groupKey, parentGroups);
    } else if (!files) files = await repo.reads.commitFiles(oid, commit, { signal });
    // Do not retain huge changesets in the history cache.
    if (files.length < 3000) repo.filesCache.set(key, files);
    return { files: files.map(file => ({ ...file, baseOid: commit.parents[0], afterOid: oid })), parentGroups };
  }

  async parentSubject(repo, oid, signal) {
    const row = this.known.get(oid);
    if (row) return row.subject;
    try {
      const { message } = await this.readCommit(repo, oid, signal);
      return message.trimStart().split(/\r?\n\s*\r?\n/, 1)[0].replace(/\r?\n/g, ' ');
    } catch (error) {
      if (signal.aborted) throw error;
      return '';
    }
  }

  toClient(file, tokens, caption) {
    const id = String(++this.changeId);
    const { comparison } = this;
    const worktreeHead = file.workingTree ? (comparison?.left.worktree ? comparison.left.oid
      : comparison?.right.worktree ? comparison.right.oid : this.repo.snapshot.head.oid) : undefined;
    tokens.set(id, { ...file, caption, worktreeHead });
    return { id, path: file.path, pathKey: file.pathKey,
      from: file.status === 'R' || file.status === 'C' ? file.old?.path : undefined,
      status: file.status, submodule: file.old?.mode === '160000' || file.new?.mode === '160000',
      ambiguous: file.ambiguous, includesGap: file.includesGap, apply: canApply(file), parentGroup: file.parentGroup,
      repositoryVersion: Boolean(repositoryVersion(file) && repositoryVersion(file).mode !== '160000'),
      sourceCandidate: regularMode(editableFileSide(file)?.mode)
    };
  }

  async loadSelection(preserveFiles = false) {
    this.cancel('diff');
    const pendingKeys = this.pendingCommitFileKeys;
    const kept = preserveFiles ? pendingKeys ?? selectedFileKeys(this.selectionFiles, this.fileSelection.commit) : undefined;
    this.pendingCommitFileKeys = kept;
    this.selectionFiles.clear();
    this.fileSelection.commit.clear();
    const revision = ++this.selectionRevision;
    const state = this.selection.asPacket();
    const publish = packet => {
      this.selectionPacket = { ...state, revision, ...packet };
      this.send('selection', this.selectionPacket);
    };
    const { repo } = this;
    if (!this.canRead || !state.focus || state.selected.length > MAX_SELECTION) {
      this.cancel('selection');
      publish(state.selected.length > MAX_SELECTION ? { selectionOverLimit: MAX_SELECTION } : {});
      return;
    }
    const request = this.start('selection');
    const { signal } = request;
    const selected = state.selected.length === 1 ? state.selected : this.rows.filter(row => this.selection.selected.has(row.oid)).map(row => row.oid);
    const multi = selected.length > 1;
    let processed = 0;
    try {
      const publishProgress = () => {
        if (!preserveFiles) publish({ loading: true, total: selected.length, processed });
      };
      publishProgress();
      const items = await mapWithLimit(selected, 4, signal, async oid => {
        const row = this.known.get(oid);
        let commit, files, parentGroups, error;
        try {
          if (row?.worktree) {
            files = await this.worktreeChanges(repo, row.baseOid);
            files = files.map(file => ({ ...file, baseOid: row.baseOid, afterOid: oid }));
          } else {
            commit = await this.readCommit(repo, oid, signal);
            ({ files, parentGroups } = await this.readFiles(repo, oid, commit, signal, !multi));
          }
        } catch (failure) { if (signal.aborted) throw failure; error = errorText(failure); }
        if (this.active('selection', request)) { processed++; publishProgress(); }
        return { row, commit, files, parentGroups, error };
      });
      if (!this.active('selection', request)) return;
      const focus = items.find(item => item.row.oid === state.focus);
      const detail = multi || focus.row.worktree ? undefined : { oid: focus.row.oid,
          ...(focus.commit || { message: focus.row.subject, author: focus.row.author, parents: focus.row.parents }),
          date: focus.row.date, shallowBoundary: focus.row.shallowBoundary };
      const label = oid => oid.startsWith('worktree:') ? t('history.workingTree') : shortOid(oid);
      const failures = items.filter(item => item.error).map(item => `${label(item.row.oid)} · ${item.error}`);
      const merged = multi ? await combineChanges(items.filter(item => item.files),
        oid => repo.reads.firstParentHistory(oid, { signal }), signal) : focus.files || [];
      if (!this.active('selection', request)) return;
      const parents = !multi && focus.parentGroups?.length
        ? await mapWithLimit(focus.parentGroups, 4, signal, async group => ({ ...group, subject: await this.parentSubject(repo, group.oid, signal) }))
        : [];
      if (!this.active('selection', request)) return;
      const caption = file => `${file.baseOid ? label(file.baseOid) : t('history.emptyTree')} → ${label(file.afterOid)}`;
      const files = merged.map(file => this.toClient({ ...file, partial: failures.length > 0 }, this.selectionFiles, caption(file)));
      const parentGroups = parents.map(({ oid, subject, files }) => ({ oid, subject, files: files.map(file => {
        const change = { ...file, baseOid: oid, afterOid: focus.row.oid, parentGroup: oid };
        return this.toClient(change, this.selectionFiles, caption(change));
      }) }));
      const selectedFiles = restoreFileKeys(this.selectionFiles, kept);
      this.fileSelection.commit = new Set(selectedFiles);
      publish({ detail, failures, files, parentGroups, total: selected.length, ...(preserveFiles ? { selectedFiles } : {}) });
    } catch (error) {
      if (this.active('selection', request)) publish({ failures: [errorText(error)] });
    } finally {
      if (this.active('selection', request)) {
        this.pendingCommitFileKeys = undefined;
        this.requests.delete('selection');
      }
    }
  }

  async readComparisonWorktree(repo, comparison, side, snapshot, signal) {
    const { left, right } = comparison;
    const other = side === 'left' ? right : left;
    const local = this.worktreeChanges(repo, comparison[side].oid, snapshot);
    const [diff, changes] = await Promise.allSettled([left.oid === right.oid ? local : repo.reads.worktreeFiles(other.oid, { signal }), local]);
    return { files: diff.status === 'fulfilled' ? diff.value : undefined,
      error: diff.status === 'rejected' ? errorText(diff.reason) : undefined,
      worktreeError: changes.status === 'rejected' ? errorText(changes.reason) : undefined,
      worktreeSide: side, hasChanges: changes.status === 'fulfilled' && changes.value.length > 0 };
  }

  publishComparison(comparison, facts, state, preserveFiles = false) {
    const { left, right } = comparison;
    const label = endpoint => endpoint.worktree ? endpoint.name : shortOid(endpoint.oid);
    const caption = `${label(left)} → ${label(right)}`;
    const counts = facts.counts && { ...facts.counts };
    if (counts && state.hasChanges) counts[state.worktreeSide]++;
    const kept = preserveFiles ? selectedFileKeys(this.snapshotFiles, this.fileSelection.snapshot) : undefined;
    this.snapshotFiles.clear();
    const files = state.files?.map(file => this.toClient(left.worktree ? reverseWorktreeChange(file) : file, this.snapshotFiles, caption));
    const selectedFiles = restoreFileKeys(this.snapshotFiles, kept);
    this.fileSelection.snapshot = new Set(selectedFiles);
    const packet = this.comparePacket = { files, error: state.error, graphError: facts.graphError || state.worktreeError, counts,
      same: left.oid === right.oid && Boolean(files && !files.length), common: facts.common,
      ...(preserveFiles ? { selectedFiles } : {}) };
    this.send('comparison', packet);
  }

  async loadComparison() {
    const { repo, comparison } = this;
    if (!this.canRead || !comparison || this.requests.has('comparison')) return;
    this.snapshotFiles.clear();
    this.fileSelection.snapshot.clear();
    const request = this.start('comparison');
    this.comparePacket = { loading: true };
    this.send('comparison', this.comparePacket);
    const { left, right } = comparison;
    const opts = { signal: request.signal };
    const snapshot = repo.snapshot;
    const side = left.worktree ? 'left' : right.worktree ? 'right' : undefined;
    const [diff, counts, ancestor] = await Promise.allSettled([
      side ? this.readComparisonWorktree(repo, comparison, side, snapshot, request.signal)
        : repo.reads.branchFiles(left.oid, right.oid, opts).then(files => ({ files })),
      repo.reads.divergence(left.oid, right.oid, opts), repo.reads.commonAncestor(left.oid, right.oid, opts)
    ]);
    if (!this.active('comparison', request)) return;
    this.comparisonFacts = { counts: counts.status === 'fulfilled' ? counts.value : undefined,
      graphError: [counts, ancestor].map(result => result.status === 'rejected' ? errorText(result.reason) : undefined).find(Boolean),
      common: ancestor.status === 'fulfilled' ? ancestor.value : undefined };
    this.comparisonWorktreeVersion = snapshot;
    this.publishComparison(comparison, this.comparisonFacts, diff.status === 'fulfilled' ? diff.value : { error: errorText(diff.reason) });
    this.requests.delete('comparison');
    if (side) void this.syncHistoryWorktree();
  }

  async previewWorktreeFile(repo, head, pathKey, check) {
    check();
    const selection = this.panelSelection;
    const request = this.start('panelPreview');
    const current = () => this.panelSelection === selection && this.active('panelPreview', request) &&
      this.canRead && this.registry.active === repo && sameHead(repo.snapshot.head, head);
    try {
      const files = await repo.reads.worktreeFiles(head.oid, { signal: request.signal });
      if (!current()) return;
      check();
      const file = files.find(change => change.pathKey === pathKey);
      if (!file) throw new BranchError(t('history.noWorktreeChanges'));
      const caption = `${shortOid(head.oid)} → ${t('history.workingTree')}`;
      await this.documents.open(repo, { ...file, caption, worktreeHead: head.oid }, request.signal, current);
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (this.active('panelPreview', request)) this.requests.delete('panelPreview');
    }
  }

  async openDiff(token) {
    if (!this.canRead || typeof token !== 'string' || !/^\d+$/.test(token)) return;
    const tokens = this.selectionFiles.has(token) ? this.selectionFiles : this.snapshotFiles;
    const change = tokens.get(token);
    const repo = this.repo;
    if (!change || change.ambiguous || !repo) return;
    const worktreeCurrent = () => !change.worktreeHead || repo.snapshot?.head.oid === change.worktreeHead;
    if (!worktreeCurrent()) throw new BranchError(t('history.worktreeMoved'));
    const request = this.start('diff');
    const current = () => this.active('diff', request) && tokens.get(token) === change && this.registry.active === repo && worktreeCurrent();
    try { await this.documents.open(repo, change, request.signal, current); }
    catch (error) { if (current()) throw error; }
    finally { if (this.active('diff', request)) this.requests.delete('diff'); }
  }

  actionContext(context, area, followSelection = true) {
    const { repo, generation, selectionRevision: revision } = this;
    const head = repo?.snapshot?.head;
    const check = () => {
      const webview = context?.webview ?? context?.webviewId;
      if (!this.canRead || this.registry.active !== repo || !vscode.workspace.isTrusted || webview !== 'git-branch.log' ||
        context.gbArea !== area || context.gbGeneration !== generation || this.generation !== generation || context.gbRepo !== repo.id ||
        context.gbRevision !== revision || (followSelection && this.selectionRevision !== revision) || (head?.ref || '') !== context.gbHeadRef ||
        (head?.oid || '') !== context.gbHeadOid || !sameHead(repo.snapshot.head, head)) {
        throw new BranchError(t('history.staleAction'));
      }
    };
    check();
    return { repo, head, check };
  }

  commitRows(oid) {
    if (!this.known.has(oid)) return [];
    if (!this.selection.selected.has(oid)) return [this.known.get(oid)];
    return this.rows.filter(row => this.selection.selected.has(row.oid));
  }

  copySelection(source, revision) {
    if (!this.canRead || this.registry.active !== this.repo || !vscode.workspace.isTrusted || revision !== this.selectionRevision) return;
    let text;
    if (source === 'log') {
      text = this.displayRows().filter(row => this.selection.selected.has(row.oid)).map(row => row.subject || t('history.noSubject'));
    } else {
      const tokens = this.fileTokens(source);
      if (!tokens || (source === 'snapshot' && !this.comparison)) return;
      const selected = this.fileSelection[source];
      text = [...tokens].filter(([id]) => selected.has(id)).map(([, file]) => file.path.slice(file.path.lastIndexOf('/') + 1));
    }
    if (text.length) return vscode.env.clipboard.writeText(text.join('\n'));
  }

  async editSelectedCommit(context) {
    const oid = context?.gbOid;
    if (this.editPrompt || this.editShortcutPending || context?.gbRevision !== this.selectionRevision ||
      this.selection.selected.size !== 1 || !this.selection.selected.has(oid) || this.known.get(oid)?.worktree) return;
    this.editShortcutPending = true;
    try { return await this.commitCommand('editMessage', { ...context, webview: 'git-branch.log' }); }
    finally { this.editShortcutPending = false; }
  }

  async commitCommand(kind, context) {
    if (context?.gbArea !== 'commit') return;
    const { repo, head, check } = this.actionContext(context, 'commit');
    const rows = this.commitRows(context.gbOid);
    if (!rows.length) throw new BranchError(t('history.staleAction'));
    if (rows.some(row => row.worktree)) throw new BranchError(t('history.worktreeNotACommit'));
    if (rows.length > 1 && !['copyRevision', 'cherryPick', 'revert'].includes(kind)) throw new BranchError(t('history.singleCommitRequired'));
    if (rows.length > MAX_SELECTION && kind !== 'copyRevision') throw new BranchError(t('history.selectionLimit', { count: MAX_SELECTION }));
    if (['cherryPick', 'revert', 'undo', 'editMessage', 'squash', 'drop'].includes(kind) && rows.some(row => row.shallowBoundary)) {
      throw new BranchError(t('history.incompleteCommitHistory'));
    }
    return this.ui.historyCommit(kind, repo, head, rows, check);
  }

  async worktreeCommand(kind, context) {
    if (context?.gbArea !== 'worktree') return;
    const { repo, head, check } = this.actionContext(context, 'worktree', false);
    const row = this.known.get(context.gbOid);
    const { comparison } = this;
    const endpoint = comparison?.[row?.side];
    if (!row?.worktree || !head?.ref || row.baseOid !== head.oid || (comparison && !endpoint?.worktree)) {
      throw new BranchError(t('history.staleAction'));
    }
    if (this.localAction) return;
    const pending = this.localAction = Symbol();
    try {
      const result = await this.ui.localChanges(kind, repo, head, check);
      if (result && comparison && this.repo === repo && this.comparison === comparison && repo.snapshot?.head.oid) {
        // Refresh the changed worktree without silently moving the other, pinned endpoint.
        this.comparison = { ...comparison, [row.side]: { ...endpoint, oid: repo.snapshot.head.oid } };
        this.reset(true);
      }
    } finally {
      if (this.localAction === pending) this.localAction = undefined;
    }
  }

  fileTokens(source) {
    return source === 'commit' ? this.selectionFiles : source === 'snapshot' ? this.snapshotFiles : undefined;
  }

  async fileCommand(kind, context) {
    if (context?.gbArea !== 'file') return;
    const { repo, head, check } = this.actionContext(context, 'file');
    const { gbSource: source, gbToken: token } = context;
    const tokens = this.fileTokens(source);
    const change = tokens?.get(token);
    if (!change || change.ambiguous) throw new BranchError(t('history.staleAction'));
    if (kind === 'showDiff') return this.openDiff(token);
    const apply = kind === 'applyFiles';
    const selection = () => this.fileSelection[source].has(token) ? [...this.fileSelection[source]] : [token];
    const selected = this.fileSelection[source];
    if (apply && selected.has(token) && selected.size > MAX_PATCH_FILES) {
      throw new BranchError(t('git.historyPatchFileLimit', { count: MAX_PATCH_FILES }));
    }
    const ids = apply ? selection() : [token];
    if (apply && ids.join(',') !== context.gbFiles) throw new BranchError(t('history.staleAction'));
    const chosen = ids.map(id => tokens.get(id));
    if (chosen.some(file => !file)) throw new BranchError(t('history.staleAction'));
    const guard = () => {
      check();
      if (this.fileTokens(source) !== tokens || tokens.get(token) !== change || (apply &&
        (selection().join(',') !== context.gbFiles || ids.some((id, i) => tokens.get(id) !== chosen[i])))) throw new BranchError(t('history.staleAction'));
    };
    if (kind === 'editSource') return this.documents.openSource(repo, change, guard);
    if (kind === 'openRepositoryVersion') return this.documents.openVersion(repo, change, guard);
    if (apply) {
      if (chosen.some(file => file.parentGroup !== change.parentGroup)) throw new BranchError(t('history.mixedParentChanges'));
      return this.ui.applyHistoryFiles(repo, head, chosen, guard);
    }
  }

  async probeFileMenu(source, token) {
    const tokens = this.fileTokens(source), file = tokens?.get(token), repo = this.repo;
    const side = editableFileSide(file || {});
    if (!this.canRead || !regularMode(side?.mode)) return;
    const request = this.start('fileMenu');
    let editSource = false;
    try { editSource = Boolean((await safeWorktreeFile(repo.root.fsPath, side.pathKey, { allowMissing: true })).stat); }
    catch { /* Missing, special or outside the current working tree. */ }
    if (this.active('fileMenu', request)) {
      if (tokens.get(token) === file) this.send('fileMenu', { token, editSource });
      this.requests.delete('fileMenu');
    }
  }

  askStashMessage(repo, head, oid) {
    return this.askMessage(repo, head, oid, '', {
      title: t('command.stashWorktree'), submit: t('history.worktreeStashButton'),
      messageLabel: t('history.worktreeStashLabel'), hint: t('action.worktreeStashMessage'),
      invalidMessage: t('action.worktreeStashMessageInvalid'), singleLineBytes: 4096
    });
  }

  askCommitMessage(repo, head, oid, value, mode = 'edit') {
    const text = mode === 'commit' ? { title: t('history.worktreeCommitButton'), submit: t('history.worktreeCommitButton'),
      warning: t('history.worktreeCommitPolicy') } : mode === 'amend' ? { title: t('history.worktreeAmendButton'),
      submit: t('history.worktreeAmendButton'), warning: t('history.worktreeAmendPolicy') } :
      { title: t('history.editTitle'), submit: t('history.rewriteCommit'), warning: t('history.editWarning') };
    return this.askMessage(repo, head, oid, value, { ...text, messageLabel: t('history.editMessage') });
  }

  askMessage(repo, head, oid, value, fields) {
    if (!this.visible || repo !== this.repo) return Promise.resolve();
    this.finishEdit();
    const packet = { id: randomBytes(16).toString('hex'), value, ...fields, label: t('history.editContext', {
      repo: repo.name, branch: head.ref.slice(HEADS.length), oid: shortOid(oid)
    }) };
    return new Promise(resolve => {
      this.editPrompt = { packet, resolve };
      this.send('editPrompt', packet);
    });
  }

  async onMessage(message) {
    if (!message || typeof message !== 'object' || !this.view) return;
    if (message.type === 'ready') {
      this.ready = true;
      this.fileIconThemeId = undefined;
      this.fileSelection.commit.clear();
      this.fileSelection.snapshot.clear();
      if (this.visible) this.resume();
      return;
    }
    if (!this.visible || message.generation !== this.generation || message.repoId !== this.repo?.id) return;
    switch (message.type) {
      case 'branchAction': return this.onBranchAction?.(message.action, {
        webview: 'git-branch.log', gbArea: 'branch', gbRepo: message.repoId,
        gbRef: message.ref, gbBranchRevision: message.revision
      });
      case 'branchToolbar': return this.onBranchToolbar?.(message.action);
      case 'chooseRange': return this.comparison ? this.pickComparisonEndpoint('left') : this.ui.chooseRange({ anchor: 'range' });
      case 'chooseTarget': return this.pickComparisonEndpoint('right');
      case 'panelSelection': {
        const selection = this.panelSelection;
        if (!selection || message.id !== selection.packet.id) return;
        if (message.action === 'cancel') this.finishPanelSelection(selection);
        else if (message.action === 'accept' && vscode.workspace.isTrusted) {
          const result = selection.submit(message.value);
          if (result !== undefined) this.finishPanelSelection(selection, result);
        } else if (message.action === 'preview') return selection.preview?.(message.value);
        return;
      }
      case 'refresh': {
        if (this.endpointPick) return;
        const { repo, comparison } = this;
        await this.registry.refresh();
        // In a comparison, Refresh also re-pins the endpoints, replacing "Compare Again".
        if (repo !== this.repo || comparison !== this.comparison || this.endpointPick) return;
        if (comparison) return this.recompare();
        if (message.generation === this.generation) this.reset(true);
        return;
      }
      case 'setFilter': return this.setFilter(message.filter);
      case 'historyPaths': return this.suggestHistoryPaths(message);
      case 'toggleComparisonGroup': return this.toggleComparisonGroup(message.side);
      case 'loadMore': return this.loadPage();
      case 'selectAllCommits':
        if (this.selection.selectAll(this.displayRows(), message.focusedOid)) return this.loadSelection();
        return;
      case 'clearCommits':
        if (this.selection.selected.size) {
          this.selection.clear();
          return this.loadSelection();
        }
        return;
      case 'select': {
        const { oid, mode } = message;
        const row = this.known.get(oid);
        if (!row || (this.comparison && this.collapsedGroups.has(row.side)) || !['replace', 'toggle', 'range', 'extend'].includes(mode)) return;
        if (!this.selection.select(oid, mode, this.displayRows())) {
          void vscode.window.showWarningMessage(t('history.selectionLimit', { count: MAX_SELECTION }));
          return;
        }
        return this.loadSelection();
      }
      case 'retrySelection': return this.loadSelection();
      case 'copySelection': return this.copySelection(message.source, message.revision);
      case 'editSelectedCommit': return this.editSelectedCommit(message.context);
      case 'retryComparison': return this.loadComparison();
      case 'filesLayout': {
        if (!['tree', 'list'].includes(message.layout)) return;
        this.filesLayout = message.layout;
        return this.context.workspaceState?.update(FILE_LAYOUT, message.layout);
      }
      case 'selectFiles': {
        const { source, ids } = message;
        const tokens = this.fileTokens(source);
        if (!tokens || !Array.isArray(ids) || ids.length > tokens.size || !ids.every(id => tokens.has(id))) return;
        this.fileSelection[source] = new Set(ids);
        return;
      }
      case 'probeFileMenu': return this.probeFileMenu(message.source, message.token);
      case 'finishEdit': {
        const prompt = this.editPrompt;
        if (!prompt || message.id !== prompt.packet.id) return;
        const { value } = message;
        if (value === undefined) this.finishEdit();
        else if (vscode.workspace.isTrusted && typeof value === 'string') {
          const max = prompt.packet.singleLineBytes;
          if (max ? !/[\0\r\n]/.test(value) && Buffer.byteLength(value) <= max : value.trim()) this.finishEdit(value);
        }
        return;
      }
      case 'openDiff': return this.openDiff(message.token);
      case 'editFileSource': return this.fileCommand('editSource', { ...message.context, webview: 'git-branch.log' });
      case 'swap':
        if (!this.comparison || this.endpointPick) return;
        this.comparison = { left: this.comparison.right, right: this.comparison.left };
        this.collapsedGroups = new Set([...this.collapsedGroups].map(side => side === 'left' ? 'right' : 'left'));
        this.reset(true);
        return;
      case 'exitComparison': return this.exitComparison();
      default: return undefined;
    }
  }

  html(webview, media) {
    const asset = name => webview.asWebviewUri(vscode.Uri.joinPath(media, name));
    const nonce = randomBytes(18).toString('base64');
    const messages = escapeHtml(JSON.stringify(historyMessages()));
    const font = installedCodiconFont(vscode.env.appRoot);
    return `<!doctype html>
<html lang="${locale()}" data-messages="${messages}"${font ? ` data-codicon-font="${font}"` : ''}>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource}; font-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${asset('graph.css')}">
<title>${htmlText('view.history')}</title>
</head>
<body>
<nav class="workbench-nav" aria-label="${htmlText('history.navigation')}">
  <button data-workbench-side="branches" aria-pressed="false" type="button">${htmlText('view.branches')}</button>
  <button data-workbench-side="history" aria-pressed="true" type="button">${htmlText('view.history')}</button>
</nav>
<div id="workbench" class="git-workbench" data-side="history">
  <aside id="branch-pane" class="branch-pane" aria-label="${htmlText('view.branches')}">
    <header id="branch-toolbar" class="branch-toolbar"></header>
    <div id="branch-list" class="branch-list scroll" role="group" aria-label="${htmlText('view.branches')}"></div>
  </aside>
  <div id="branch-splitter" class="splitter branch-splitter" aria-hidden="true"></div>
  <section class="history-pane" aria-label="${htmlText('view.history')}">
<nav id="compact-nav" class="compact-nav" aria-label="${htmlText('history.navigation')}">
  <button data-pane="log" aria-pressed="true" type="button">${htmlText('history.graph')}</button>
  <button data-pane="files" aria-pressed="false" type="button">${htmlText('history.files')}</button>
  <button data-pane="details" aria-pressed="false" type="button">${htmlText('history.details')}</button>
</nav>
<main id="panes" class="panes" data-pane="log">
  <section class="log-pane" aria-label="${htmlText('history.graph')}">
<header id="toolbar" class="toolbar" aria-label="${htmlText('history.toolbar')}">
  <button id="range" class="control range" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="panel-choice" title="${htmlText('history.pickRange')}"><span class="codicon codicon-git-branch" aria-hidden="true"></span><span class="ellipsis">${escapeHtml(this.target?.label || 'HEAD')}</span></button>
  ${toolbarButton('swap', 'arrow-swap', 'history.swap', 'hidden')}
  <button id="target" class="control range" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="panel-choice" title="${htmlText('history.selectTarget')}" hidden><span class="codicon codicon-git-branch" aria-hidden="true"></span><span class="ellipsis">${htmlText('history.selectTarget')}</span></button>
  <div class="toolbar-actions history-tools">
    ${toolbarButton('refresh', 'refresh', 'command.refresh')}
    ${toolbarButton('exit-compare', 'close', 'history.exitCompare', 'hidden')}
    ${toolbarButton('toggle-filters', 'filter', 'history.filterCommits', 'aria-expanded="false" aria-controls="commit-filters"')}
  </div>
</header>
<div id="notices" class="notices" role="status" hidden></div>
    <div id="commit-filters" class="commit-filters" role="search" aria-label="${htmlText('history.filterCommits')}" hidden>
      <select id="filter-type" class="control filter-input" aria-label="${htmlText('history.filterType')}">
        ${[['message', 'history.filterMessage'], ['author', 'history.author'], ['time', 'history.columnDate'],
          ['path', 'history.filterPath'], ['sha', 'history.filterSha']].map(([value, key]) =>
          `<option value="${value}">${htmlText(key)}</option>`).join('')}
      </select>
      <div class="filter-field">
        <input id="filter-text" class="control filter-input" type="text" maxlength="512" spellcheck="false" autocomplete="off" aria-describedby="filter-error">
        <button id="filter-date-range" class="control filter-input filter-date-range" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="filter-date-picker" hidden>
          <span id="filter-date-summary" class="ellipsis">${htmlText('history.filterDateRange')}</span>
        </button>
        <button id="filter-clear" class="filter-clear" type="button" title="${htmlText('history.filterClear')}" aria-label="${htmlText('history.filterClear')}" hidden>×</button>
        <div id="filter-paths" class="filter-paths" role="listbox" aria-label="${htmlText('history.filterPath')}" hidden></div>
      </div>
      <dialog id="filter-date-picker" class="filter-date-picker" aria-label="${htmlText('history.filterDateRange')}">
        <div class="date-presets" role="group" aria-label="${htmlText('history.filterPreset')}">
          ${[[1, 'history.filterToday'], [3, 'history.filterDays3'], [7, 'history.filterDays7'], [30, 'history.filterDays30']]
            .map(([days, key]) => `<button type="button" data-days="${days}">${htmlText(key)}</button>`).join('')}
        </div>
        <div class="date-calendar">
          <div class="date-navigation">
            <button id="filter-date-prev" type="button" aria-label="${htmlText('history.filterPrevMonth')}"><span aria-hidden="true">‹</span></button>
            <button id="filter-date-next" type="button" aria-label="${htmlText('history.filterNextMonth')}"><span aria-hidden="true">›</span></button>
          </div>
          <div id="filter-date-months" class="date-months"></div>
        </div>
        <footer class="date-footer">
          <span id="filter-date-draft" class="ellipsis muted" role="status"></span>
          <button id="filter-date-apply" class="control primary" type="button">${htmlText('history.filterApply')}</button>
        </footer>
      </dialog>
      <span id="filter-error" class="filter-error error" role="status" hidden></span>
    </div>
    <div id="commits-scroll" class="scroll log-scroll" tabindex="-1" aria-description="${htmlText('history.selectionHint')}">
      <div id="top-spacer"></div><div id="commits" role="listbox" aria-label="${htmlText('history.commitList')}" aria-multiselectable="true"></div><div id="bottom-spacer"></div>
      <div id="log-status" class="log-status" role="status"></div>
    </div>
  </section>
  <div id="splitter" class="splitter" aria-hidden="true"></div>
  <section class="right-pane" aria-label="${htmlText('history.filesAndDetails')}">
    <div id="file-pane" class="file-pane">
      <div class="toolbar file-header">
        <div id="file-tabs" class="file-tabs" role="tablist" aria-label="${htmlText('history.changedFiles')}">
          <button id="snapshot-tab" class="file-tab" type="button" role="tab" aria-controls="files" aria-selected="false" tabindex="-1" hidden><span class="file-tab-dot" aria-hidden="true"></span>${htmlText('history.fileDiff')}</button>
          <button id="commit-tab" class="file-tab" type="button" role="tab" aria-controls="files" aria-selected="true"><span class="file-tab-dot" aria-hidden="true"></span>${htmlText('history.commitFiles')}<span id="file-count" class="count-badge" aria-hidden="true" hidden></span></button>
        </div>
        <strong id="worktree-pick-title" class="ellipsis" hidden></strong>
        <div class="toolbar-actions file-tools">
          ${toolbarButton('expand-files', 'expand-all', 'history.expandAllFiles', this.filesLayout === 'tree' ? 'disabled' : 'hidden disabled')}
          ${toolbarButton('collapse-files', 'collapse-all', 'history.collapseAllFiles', this.filesLayout === 'tree' ? 'disabled' : 'hidden disabled')}
          ${this.filesLayout === 'tree' ? toolbarButton('file-layout', 'list-flat', 'history.viewList') : toolbarButton('file-layout', 'list-tree', 'history.viewTree')}
        </div>
      </div>
      <div id="worktree-pick-controls" class="worktree-pick-controls" hidden>
        <div id="worktree-pick-context" class="muted ellipsis"></div>
        <div class="worktree-pick-search-row">
          <input id="worktree-pick-search" type="search" autocomplete="off" spellcheck="false"
            placeholder="${htmlText('history.searchChangedFiles')}" aria-label="${htmlText('history.searchChangedFiles')}">
          <button id="worktree-pick-all" class="control" type="button"></button>
        </div>
        <div id="worktree-pick-hint" class="muted"></div>
      </div>
      <div id="files" class="scroll files" role="tabpanel" tabindex="-1" data-patch-limit="${MAX_PATCH_FILES}" aria-labelledby="commit-tab"></div>
      <footer id="worktree-pick-footer" class="worktree-pick-footer" hidden>
        <span id="worktree-pick-count" class="count-badge" role="status"></span>
        <button id="worktree-pick-cancel" class="control" type="button">${htmlText('history.cancel')}</button>
        <button id="worktree-pick-amend" class="control" type="button" hidden></button>
        <button id="worktree-pick-accept" class="control primary" type="button"></button>
      </footer>
      <footer id="snapshot-caption" class="snapshot-caption mono" hidden></footer>
    </div>
    <section id="details" class="details" aria-labelledby="detail-title">
      <h2 class="detail-heading"><button id="detail-title" class="detail-toggle" type="button" aria-expanded="true" aria-controls="detail-content"><span class="codicon codicon-chevron-down" aria-hidden="true"></span>${htmlText('history.commitDetails')}</button></h2>
      <div id="detail-content" class="detail-content scroll" tabindex="0"></div>
    </section>
  </section>
</main>
  </section>
</div>
<section id="panel-choice" class="panel-choice" role="dialog" aria-labelledby="panel-choice-title" hidden>
  <h2 id="panel-choice-title"></h2>
  <input type="search" role="combobox" aria-expanded="true" aria-controls="panel-choice-options" aria-autocomplete="list"
    autocomplete="off" spellcheck="false" placeholder="${htmlText('history.searchOptions')}" aria-label="${htmlText('history.searchOptions')}">
  <div id="panel-choice-options" class="choice-options scroll" role="listbox" aria-labelledby="panel-choice-title" tabindex="-1"></div>
</section>
<dialog id="edit-dialog" class="edit-dialog" aria-labelledby="edit-title">
  <form id="edit-form">
    <h2 id="edit-title">${htmlText('history.editTitle')}</h2>
    <p id="edit-context" class="muted"></p>
    <p id="edit-warning" class="edit-warning" hidden></p>
    <label id="edit-message-label" for="edit-message"></label>
    <textarea id="edit-message" rows="6" maxlength="131072" aria-describedby="edit-hint edit-error"></textarea>
    <p id="edit-hint" class="muted" hidden></p>
    <p id="edit-error" class="edit-warning" role="status" hidden></p>
    <div class="edit-actions">
      <button id="cancel-edit" class="control" type="button">${htmlText('history.cancel')}</button>
      <button id="submit-edit" class="control primary" type="submit">${htmlText('history.rewriteCommit')}</button>
    </div>
  </form>
</dialog>
<script nonce="${nonce}" src="${asset('translate.js')}"></script>
<script nonce="${nonce}" src="${asset('commitTime.js')}"></script>
<script nonce="${nonce}" src="${asset('historyRows.js')}"></script>
<script nonce="${nonce}" src="${asset('branches.js')}"></script>
<script nonce="${nonce}" src="${asset('fileIcons.js')}"></script>
<script nonce="${nonce}" src="${asset('panelChoice.js')}"></script>
<script nonce="${nonce}" src="${asset('dateRangePicker.js')}"></script>
<script nonce="${nonce}" src="${asset('historyFilter.js')}"></script>
<script nonce="${nonce}" src="${asset('graph.js')}"></script>
</body>
</html>`;
  }
}

module.exports = { GraphController };
