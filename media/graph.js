/* global acquireVsCodeApi */
(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const html = document.documentElement;
  const t = globalThis.gitBranchCreateTranslator(JSON.parse(html.dataset.messages));
  if (html.dataset.codiconFont) {
    const encoded = html.dataset.codiconFont;
    delete html.dataset.codiconFont;
    try {
      // A binary FontFace needs no URL request from the Webview's restricted origin.
      const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
      const font = new FontFace('VS Code Git Codicon', bytes);
      void font.load().then(loaded => {
        document.fonts.add(loaded);
        html.classList.add('has-codicons');
      }, () => { /* Keep the fallback symbols. */ });
    } catch { /* Keep the fallback symbols if the host font is unreadable. */ }
  }
  const $ = id => document.getElementById(id);
  const scroll = $('commits-scroll');
  const commits = $('commits');
  const files = $('files');
  const details = $('details');
  const detailTitle = $('detail-title');
  const detailBody = $('detail-content');
  const panes = $('panes');
  const splitter = $('splitter');
  const paneControls = [...$('compact-nav').querySelectorAll('[data-pane]')];
  const diffTab = $('snapshot-tab');
  const changesTab = $('commit-tab');
  const fileTabs = [diffTab, changesTab];
  const fileCount = $('file-count');
  const fileLayout = $('file-layout');
  const expandFiles = $('expand-files');
  const collapseFiles = $('collapse-files');
  const activeFileTab = snapshot => snapshot ? diffTab : changesTab;
  const ROW = 28; // Must match --row-height in graph.css.
  const LANE = 12;
  const DRAW_LANES = 14;
  const FILE_BATCH = 200;
  const FILE_PATCH_LIMIT = Number(files.dataset.patchLimit);
  const commitTime = globalThis.gitBranchFormatCommitTime;
  const comparisonGroups = globalThis.gitBranchComparisonGroups;
  const STATUS = {
    A: t('history.statusAdded'), C: t('history.statusCopied'), D: t('history.statusDeleted'), M: t('history.statusModified'),
    R: t('history.statusRenamed'), T: t('history.statusTypeChange'), U: t('history.statusConflict'),
    X: t('history.statusUnknown'), B: t('history.statusRewritten')
  };
  const state = { generation: 0, rows: [], entries: [], rowsByOid: new Map(), known: new Set(), meta: {}, badges: new Map(), page: {}, selection: {},
    selectedCommits: new Set(), filesById: new Map(),
    directories: new Map(), directoryDefaults: new Map(), parentViews: new Map(), fileMenus: new Map(), filesLayout: 'tree',
    selectedFiles: { commit: new Set(), snapshot: new Set() }, anchors: {}, snapshot: false, limit: FILE_BATCH, pageIntent: false };

  function el(tag, cls, text, title) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    if (title) node.title = title;
    return node;
  }

  function button(cls, label, action, title) {
    const control = el('button', cls, label, title);
    control.type = 'button';
    control.addEventListener('click', action);
    return control;
  }

  const short = oid => oid.slice(0, 8);
  const press = (node, value) => node.setAttribute('aria-pressed', String(Boolean(value)));
  const countText = (key, count) => t(`${key}${count === 1 ? 'One' : 'Other'}`, { count });
  const send = (type, data) => {
    if (state.generation) vscode.postMessage({ type, generation: state.generation, repoId: state.repoId, ...data });
  };
  function codicon(name, className = '') {
    const icon = el('span', `codicon codicon-${name} ${className}`);
    icon.setAttribute('aria-hidden', 'true');
    return icon;
  }

  const panelChoice = globalThis.gitBranchCreatePanelChoice({ el, codicon, t, send, popup: $('panel-choice'), findAnchor: anchor => {
    if (anchor === 'repository') return $('branch-toolbar').querySelector('#repository-choice');
    if (anchor?.startsWith('branch:')) return $('branch-list').querySelector(`[data-branch-ref="${CSS.escape(anchor.slice(7))}"]`);
    return anchor === 'range' || anchor === 'target' ? $(anchor) : undefined;
  } });
  const renderBranches = globalThis.gitBranchCreateBranches({ el, button, codicon, t, send, toggleChoice: panelChoice.toggle,
    toolbar: $('branch-toolbar'), list: $('branch-list') });
  const fileIcons = globalThis.gitBranchCreateFileIcons({ el, codicon, onChange: () => {
    if (state.generation) renderFiles();
  } });

  function svgNode(tag, attrs) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    return node;
  }

  function graph(row, laneLimit) {
    if (!row.graph) return svgNode('svg', { class: 'graph', width: LANE + 5, height: ROW, 'aria-hidden': 'true' });
    const { column, color, incoming, through, edges, completeTopology } = row.graph;
    const columns = Math.max(1, Math.min(laneLimit, state.page.columns || 1));
    const width = columns * LANE + 5, mid = ROW / 2;
    const x = lane => 8 + lane * LANE;
    const svg = svgNode('svg', { class: 'graph', width, height: ROW, 'aria-hidden': 'true' });
    const path = (d, laneColor, dashed = false) => svg.append(svgNode('path', { d, class: `edge lane-${laneColor}${dashed ? ' boundary' : ''}` }));
    for (const lane of through) {
      // Without a complete topology, only draw lanes whose parents are loaded.
      if (lane.column < laneLimit && (completeTopology || state.known.has(lane.oid))) path(`M${x(lane.column)},0 V${ROW}`, lane.color);
    }
    if (column >= laneLimit) {
      const marker = svgNode('text', { x: width - 8, y: mid + 4, class: 'lane-overflow' });
      marker.textContent = '⋯';
      const hint = svgNode('title', {});
      hint.textContent = t('history.laneOverflow');
      svg.append(hint, marker);
      return svg;
    }
    const start = x(column);
    if (incoming) path(`M${start},0 V${mid}`, color);
    if (row.shallowBoundary) path(`M${start},${mid + 4} v8`, color, true);
    for (const edge of edges) {
      const end = x(edge.column);
      if (edge.boundary || (!completeTopology && !state.known.has(edge.oid)) || edge.column >= laneLimit) {
        const stub = start + Math.sign(end - start) * 4;
        path(`M${start},${mid} Q${start},${mid + 6} ${stub},${ROW - 2}`, edge.color, true);
      } else if (end === start) path(`M${start},${mid} V${ROW}`, edge.color);
      else path(`M${start},${mid} C${start},${mid + 7} ${end},${mid + 7} ${end},${ROW}`, edge.color);
    }
    svg.append(svgNode('circle', { cx: start, cy: mid, r: 3.6, class: `dot lane-${color}${row.parents.length > 1 ? ' merge-dot' : ''}` }));
    return svg;
  }

  function baseContext(gbArea) {
    return { gbArea, gbGeneration: state.generation, gbRepo: state.repoId, gbRevision: state.selection.revision,
      gbHeadRef: state.meta.head?.ref || '', gbHeadOid: state.meta.head?.oid || '', preventDefaultContextMenuItems: true };
  }

  let probeTimer, pendingProbe;
  function probe(type, data) {
    const request = { type, data, generation: state.generation, revision: state.selection.revision };
    clearTimeout(probeTimer);
    pendingProbe = request;
    probeTimer = setTimeout(() => {
      if (pendingProbe === request && request.generation === state.generation && request.revision === state.selection.revision) send(type, data);
    }, 45);
  }

  function rowContext(line, getContext, requestProbe) {
    const update = () => { line.dataset.vscodeContext = JSON.stringify(getContext()); };
    update();
    line.addEventListener('contextmenu', update);
    if (requestProbe) {
      line.addEventListener('pointerenter', requestProbe);
      line.addEventListener('focusin', requestProbe);
    }
  }

  function commitActionContext(row) {
    const head = state.meta.head;
    // A virtual row has its own menu. Real commit actions check eligibility on invocation.
    if (row.worktree) return head?.ref && head.oid === row.baseOid
      ? { ...baseContext('worktree'), gbOid: row.oid } : baseContext('none');
    const selected = state.selectedCommits.has(row.oid) ? state.selection.selected : [row.oid];
    if (selected.some(oid => state.rowsByOid.get(oid)?.worktree)) return baseContext('none');
    return { ...baseContext('commit'), gbOid: row.oid };
  }

  function commitRow(row, index, size, selected, laneLimit) {
    const subject = row.subject || t('history.noSubject');
    const focused = row.oid === state.selection.focus;
    const isSelected = selected.has(row.oid);
    const time = row.worktree ? { label: '', precise: '' } : commitTime(row.date);
    const line = el('div', `commit-row${focused ? ' focused' : ''}${isSelected ? ' selected' : ''}${row.worktree ? ' worktree-row' : ''}`);
    line.classList.toggle('merge-row', row.parents.length > 1);
    line.dataset.oid = row.oid;
    line.setAttribute('role', 'presentation');
    const summary = button('commit-subject commit-grid', '', event => {
      const additive = event.ctrlKey || event.metaKey;
      const mode = event.shiftKey ? (additive ? 'extend' : 'range') : additive ? 'toggle' : 'replace';
      if (state.meta.compare) showFileTab(false);
      send('select', { oid: row.oid, mode });
    });
    summary.setAttribute('role', 'option');
    summary.setAttribute('aria-selected', String(isSelected));
    summary.setAttribute('aria-posinset', index + 1);
    summary.setAttribute('aria-setsize', size);
    const badges = state.badges.get(row.oid) || [];
    const author = row.worktree ? '' : row.author || '—';
    const hash = row.worktree ? '' : short(row.oid);
    summary.title = row.worktree ? `${subject}\n${t('history.worktreeNotACommit')}`
      : `${subject}\n${author}  ·  ${hash}  ·  ${time.precise}`;
    const message = el('span', 'commit-message');
    message.append(el('span', 'subject ellipsis', subject));
    if (badges.length) {
      const badge = codicon('tag', `ref-badge${badges.some(item => item.current) ? ' current' : ''}`);
      badge.title = badges.map(item => item.name).join('\n');
      message.append(badge);
    }
    summary.append(graph(row, laneLimit), message);
    if (!row.worktree) summary.append(el('span', 'author ellipsis', author), el('span', 'date ellipsis mono', time.label));
    line.append(summary);
    rowContext(line, () => commitActionContext(row));
    return line;
  }

  /** Comparison rows are grouped by side; collapsing only removes entries from the presentation. */
  function buildEntries() {
    if (!state.meta.compare) {
      const size = state.page.hasMore ? -1 : state.rows.length;
      state.entries = state.rows.map((row, index) => ({ row, index, size }));
      return;
    }
    const entries = [];
    for (const { side, collapsed, rows } of comparisonGroups(state.rows, state.meta.compare.collapsed)) {
      const total = state.comparison?.counts?.[side];
      const hasMore = state.page.sideHasMore?.[side];
      // An unfiltered side may have commits on later pages; show its heading as soon as the count is known.
      if (!rows.length && !(hasMore && total > 0)) continue;
      const count = total ?? rows.length;
      const countLabel = total == null && hasMore ? t('history.groupCountAtLeast', { count }) : countText('history.groupCount', count);
      entries.push({ side, count, countLabel });
      if (collapsed) continue;
      const size = hasMore ? -1 : rows.length;
      for (const [index, row] of rows.entries()) entries.push({ row, side, index, size });
    }
    state.entries = entries;
  }

  function sectionLabel(side) {
    return `${state.meta.compare[side].label} ${t('history.branchOnlySuffix')}`;
  }

  function sectionRow({ side, count, countLabel }) {
    const label = `${sectionLabel(side)} · ${countLabel}`;
    const expanded = !state.meta.compare.collapsed.includes(side);
    const line = button(`commit-section ${side}`, '', () => send('toggleComparisonGroup', { side }), label);
    line.dataset.section = side;
    line.setAttribute('aria-expanded', String(expanded));
    line.setAttribute('aria-label', label);
    const branch = el('span', 'section-label');
    branch.append(el('span', 'ellipsis', state.meta.compare[side].label), el('span', '', ` ${t('history.branchOnlySuffix')}`));
    line.append(codicon(expanded ? 'chevron-down' : 'chevron-right', 'section-chevron'), branch, el('span', 'count-badge', String(count)));
    return line;
  }

  let painted = '';
  let frame = 0;
  function renderRows(force = false) {
    if (!scroll.clientHeight) { painted = ''; return; }
    const count = state.meta.message ? 0 : state.entries.length;
    const start = Math.min(count, Math.max(0, Math.floor(scroll.scrollTop / ROW) - 8));
    const end = Math.min(count, Math.ceil((scroll.scrollTop + scroll.clientHeight) / ROW) + 8);
    const width = scroll.clientWidth;
    const key = `${start}:${end}:${width}`;
    if (!force && painted === key) return;
    painted = key;
    const laneLimit = Math.max(1, Math.min(DRAW_LANES, Math.floor((width * .25 - 5) / LANE)));
    scroll.closest('.log-pane').style.setProperty('--commit-lane-width', `${Math.min(laneLimit, state.page.columns || 1) * LANE + 5}px`);
    const focused = document.activeElement?.closest('.commit-row, .commit-section');
    const oid = focused?.dataset.oid;
    const section = focused?.dataset.section;
    const fragment = document.createDocumentFragment();
    const comparing = Boolean(state.meta.compare);
    commits.setAttribute('role', comparing ? 'group' : 'listbox');
    if (comparing) commits.removeAttribute('aria-multiselectable');
    else commits.setAttribute('aria-multiselectable', 'true');
    let restore, group, side;
    for (let i = start; i < end; i++) {
      const entry = state.entries[i];
      if (!entry.row) {
        const heading = sectionRow(entry);
        if (entry.side === section) restore = heading;
        fragment.append(heading);
        continue;
      }
      const line = commitRow(entry.row, entry.index, entry.size, state.selectedCommits, laneLimit);
      if (entry.row.oid === oid) restore = line.querySelector('.commit-subject');
      if (!entry.side) fragment.append(line);
      else {
        if (entry.side !== side) {
          side = entry.side;
          group = el('div');
          group.setAttribute('role', 'listbox');
          group.setAttribute('aria-label', sectionLabel(side));
          group.setAttribute('aria-multiselectable', 'true');
          fragment.append(group);
        }
        group.append(line);
      }
    }
    $('top-spacer').style.height = `${start * ROW}px`;
    $('bottom-spacer').style.height = `${(count - end) * ROW}px`;
    commits.replaceChildren(fragment);
    if (restore) restore.focus({ preventScroll: true });
    else if (focused) scroll.focus({ preventScroll: true });
  }

  function requestPage() {
    if (state.pageIntent || state.page.loading || !state.page.hasMore || state.meta.message) return;
    state.pageIntent = true;
    send('loadMore');
  }

  function onViewport() {
    if (frame) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      renderRows();
      // A folded side must not trigger pagination just to fill the viewport.
      const compare = state.meta.compare;
      const canScrollForMore = !compare || ['left', 'right'].some(side =>
        state.page.sideHasMore?.[side] && !compare.collapsed.includes(side));
      if (scroll.clientHeight && state.rows.length && canScrollForMore && !state.page.error &&
          scroll.scrollTop + scroll.clientHeight >= (state.entries.length - 8) * ROW) requestPage();
    });
  }

  const historyFilter = globalThis.gitBranchHistoryFilter($, t, send, () => setPane('log'));
  const isComparing = meta => Boolean(meta.compare);

  function renderHeader() {
    const { meta, comparison } = state;
    const ready = Boolean(meta.repository && !meta.message);
    const mode = meta.compare;
    const comparing = isComparing(meta);
    const picking = Boolean(meta.pickingEndpoint);
    const selector = (id, label, { title = label, hidden = false } = {}) => {
      const control = $(id);
      control.hidden = hidden;
      control.disabled = !ready;
      control.title = title;
      control.setAttribute('aria-label', title);
      control.lastElementChild.textContent = label;
    };
    const base = mode?.left.label ?? meta.range ?? t('history.pickRange');
    const target = mode?.right.label ?? t('history.selectTarget');
    selector('range', base, { title: comparing ? t('history.baseLabel', { name: base }) : base });
    selector('target', target, { title: mode ? t('history.targetLabel', { name: target }) : target, hidden: !comparing });
    historyFilter.render({ ready, comparing, filter: state.page.filter });
    $('refresh').disabled = !meta.repository || picking;
    $('exit-compare').hidden = !comparing;
    $('swap').hidden = !mode;
    $('swap').disabled = !ready || picking;
    const notices = [meta.shallow && t('history.shallow'), mode?.stale && t('history.stale'),
      mode && comparison?.common === false && t(meta.shallow ? 'history.noLocalAncestor' : 'history.noAncestor'),
      comparison?.graphError && t('history.partialCompare', { detail: comparison.graphError })].filter(Boolean);
    $('notices').hidden = !notices.length;
    $('notices').textContent = notices.join('  ');
  }

  function renderLogStatus() {
    const { page, meta, rows, comparison } = state;
    const status = $('log-status');
    status.replaceChildren();
    if (meta.message) status.textContent = meta.message;
    else if (page.error) status.append(el('span', 'error', page.error), button('link', t('history.retry'), requestPage));
    else if (page.loading || !state.generation) status.textContent = t('history.loadingCommits');
    else if (!page.hasMore && !rows.length) {
      if (meta.compare && comparison?.same) status.textContent = t('history.sameTip');
      else if (page.filter) status.textContent = t('history.filteredEmpty');
      else status.textContent = t(meta.compare ? 'history.noUniqueCommits' : 'history.noCommitsInRange');
    }
    status.hidden = !status.hasChildNodes();
  }

  function fileActionContext(file, source) {
    const selected = state.selectedFiles[source];
    const set = selected.has(file.id) ? selected : new Set([file.id]);
    const batch = set.size <= FILE_PATCH_LIMIT ? [...set] : [];
    return { ...baseContext('file'), gbToken: file.id, gbSource: source, gbFiles: batch.join(','),
      gbCanShowDiff: !file.ambiguous, gbCanEditSource: state.fileMenus.get(file.id) ?? file.sourceCandidate,
      gbCanOpenVersion: file.repositoryVersion,
      gbCanApplyFiles: batch.length > 0 && batch.every(id => {
        const candidate = state.filesById.get(id);
        return candidate?.apply && candidate.parentGroup === file.parentGroup;
      }) };
  }

  function markFileSelection(row, selected) {
    row.classList.toggle('selected', selected);
    press(row, selected);
  }

  function updateFileSelection(source, next) {
    state.selectedFiles[source] = next;
    if (files.dataset.tab === source) {
      for (const row of files.querySelectorAll('.file-row')) markFileSelection(row, next.has(row.dataset.fileId));
    }
    send('selectFiles', { source, ids: [...next] });
  }

  function selectFile(event, file, source) {
    const additive = event.ctrlKey || event.metaKey;
    const selected = state.selectedFiles[source];
    const next = new Set(additive ? selected : []);
    if (event.shiftKey) {
      const visible = [...files.querySelectorAll('.file-row')].filter(row => !row.closest('details:not([open])')).map(row => row.dataset.fileId);
      const end = visible.indexOf(file.id);
      const start = visible.indexOf(state.anchors[source]);
      if (start < 0 || end < 0) next.add(file.id);
      else for (let i = Math.min(start, end); i <= Math.max(start, end); i++) next.add(visible[i]);
    } else {
      if (additive && selected.has(file.id)) next.delete(file.id);
      else next.add(file.id);
    }
    if (!event.shiftKey || !state.anchors[source]) state.anchors[source] = file.id;
    updateFileSelection(source, next);
  }

  function fileLabel(file, inTree) {
    const separator = file.path.lastIndexOf('/');
    const label = el('span', 'file-label');
    label.append(el('span', `file-name ellipsis status-${file.status}`, file.path.slice(separator + 1)));
    if (!inTree && separator >= 0) label.append(el('span', 'file-directory ellipsis', file.path.slice(0, separator)));
    return label;
  }

  function fileRow(file, source, depth) {
    const inTree = depth !== undefined;
    const path = file.from ? `${file.from} → ${file.path}` : file.path;
    const label = STATUS[file.status] || t('history.statusChange');
    const note = file.ambiguous ? t('history.cannotCombine') : file.includesGap ? t('history.includesUnselected') : '';
    const row = button(inTree ? 'file-row tree-file' : 'file-row', '', event => selectFile(event, file, source),
      [label, path, note].filter(Boolean).join(' · '));
    row.dataset.fileId = file.id;
    if (inTree) row.style.setProperty('--tree-depth', depth);
    // A single click only moves the selection; the Diff opens on double click.
    row.addEventListener('dblclick', () => { if (!file.ambiguous) send('openDiff', { token: file.id }); });
    markFileSelection(row, state.selectedFiles[source].has(file.id));
    const icon = fileIcons.icon(file.path, false);
    if (icon) row.append(icon);
    row.append(fileLabel(file, inTree));
    if (file.submodule) row.append(el('span', 'submodule', t('history.submodule')));
    if (note) row.append(codicon('warning', 'file-warning'));
    const diffLabel = file.ambiguous ? `${label} · ${path}` : t('history.openDiffLabel', { status: label, path, commit: '' });
    row.setAttribute('aria-label', [diffLabel, note].filter(Boolean).join(' · '));
    rowContext(row, () => fileActionContext(file, source), () => {
      if (file.sourceCandidate && !state.fileMenus.has(file.id)) probe('probeFileMenu', { source, token: file.id });
    });
    return row;
  }

  function fileFolder(label, key, open, onToggle, iconPath, depth, control) {
    const entry = el('details', iconPath ? 'file-folder tree-folder' : 'file-folder parent-group');
    const summary = el('summary');
    summary.dataset.fileFolder = key;
    summary.append(codicon('chevron-down', 'tree-arrow'));
    if (control) summary.append(control);
    const icon = iconPath && fileIcons.icon(iconPath, true);
    if (icon) summary.append(icon);
    summary.append(el('span', 'file-name ellipsis', label, label));
    const inTree = depth !== undefined;
    const children = el('div', inTree ? 'tree-children' : 'file-children');
    if (inTree) entry.style.setProperty('--tree-depth', depth);
    entry.append(summary, children);
    entry.open = open;
    entry.addEventListener('toggle', () => { if (entry.isConnected) onToggle(entry.open); });
    return { entry, children };
  }

  const sortedFileLists = new WeakMap();
  const fileTrees = new WeakMap();

  function sortedFiles(list) {
    if (!sortedFileLists.has(list)) {
      sortedFileLists.set(list, [...list].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    }
    return sortedFileLists.get(list);
  }

  function indexFileTree(list) {
    const cached = fileTrees.get(list);
    if (cached) return cached;
    const tree = { dirs: new Map(), entries: [] };
    list.forEach((file, index) => {
      const raw = atob(file.pathKey).split('/');
      const names = file.path.split('/');
      let folder = tree;
      for (let i = 0; i < raw.length - 1; i++) {
        let dir = folder.dirs.get(raw[i]);
        if (!dir) {
          dir = { name: names[i], pathKey: btoa(raw.slice(0, i + 1).join('/')),
            iconPath: names.slice(0, i + 1).join('/'), index, dirs: new Map(), entries: [] };
          folder.dirs.set(raw[i], dir);
          folder.entries.push(dir);
        }
        folder = dir;
      }
      folder.entries.push({ index });
    });
    fileTrees.set(list, tree);
    return tree;
  }

  function fileTree(root, list, source, scope, limit, rowFor, folderControl) {
    const { compact = true, separator = '/' } = state.treeOptions ?? {};
    const fill = (container, folder, depth, topLevel = false) => {
      // Entries are inserted in full-path order; a directory takes its first file's position.
      for (const node of folder.entries) {
        if (node.index >= limit) break;
        if (!node.dirs) { container.append(rowFor(list[node.index], source, depth)); continue; }
        const key = `${source}:${scope}:${node.pathKey}`;
        let end = node;
        let label = node.name;
        // Explorer keeps the repository's immediate children separate; use the entire list for deeper chains.
        while (compact && !topLevel && end.entries.length === 1 && end.dirs.size === 1) {
          [end] = end.entries;
          label += `${separator}${end.name}`;
        }
        const open = state.directories.get(key) ?? state.directoryDefaults.get(source) ?? true;
        const { entry, children } = fileFolder(label, key, open,
          expanded => state.directories.set(key, expanded), end.iconPath, depth, folderControl?.(end, list, key));
        fill(children, end, depth + 1);
        container.append(entry);
      }
    };
    fill(root, indexFileTree(list), scope ? 1 : 0, true);
  }

  const filePageEnds = new Map();
  const filePagination = new IntersectionObserver(entries => {
    if (!files.clientHeight) return;
    for (const { target, isIntersecting } of entries) {
      const next = filePageEnds.get(target);
      if (!next || !isIntersecting || target.closest('details:not([open])')) continue;
      next();
      // Rendering replaces the sentinels, so the remaining entries are stale.
      break;
    }
  }, { root: files, rootMargin: `0px 0px ${8 * ROW}px 0px` });

  function renderFileBatch(root, list, source, scope, limit, next, rowFor = fileRow, folderControl) {
    const sorted = sortedFiles(list);
    if (state.filesLayout === 'tree') fileTree(root, sorted, source, scope, limit, rowFor, folderControl);
    else for (const file of sorted.slice(0, limit)) root.append(rowFor(file, source));
    if (limit < list.length) {
      const end = el('div', 'file-page-end');
      end.setAttribute('aria-hidden', 'true');
      root.append(end);
      filePageEnds.set(end, next);
      filePagination.observe(end);
    }
  }

  function renderParentGroup(root, group) {
    const { oid, subject, files: list } = group;
    const view = state.parentViews.get(oid) || { open: state.directoryDefaults.get('commit') ?? false, limit: FILE_BATCH };
    state.parentViews.set(oid, view);
    const title = t('history.changesToParent', { parent: [short(oid), subject].filter(Boolean).join(' ') });
    const inTree = state.filesLayout === 'tree';
    const { entry, children } = fileFolder(title, `parent:${oid}`, view.open, open => {
      view.open = open;
      if (open && !children.hasChildNodes()) fill();
    }, undefined, inTree ? 0 : undefined);
    const fill = () => renderFileBatch(children, list, 'commit', oid, view.limit, () => {
      view.limit += FILE_BATCH;
      renderFiles();
    });
    if (entry.open) fill();
    root.append(entry);
  }

  // Both history modes share one tab strip and panel; only Diff is comparison-specific.
  function renderFileTabs(comparing, snapshot, count, countLabel) {
    const activeTab = activeFileTab(snapshot);
    const restoreFocus = !comparing && document.activeElement === diffTab;
    diffTab.hidden = !comparing;
    for (const tab of fileTabs) {
      tab.setAttribute('aria-selected', String(tab === activeTab));
      tab.tabIndex = tab === activeTab ? 0 : -1;
      if (tab === activeTab && countLabel) tab.setAttribute('aria-description', countLabel);
      else tab.removeAttribute('aria-description');
    }
    fileCount.hidden = count === undefined;
    fileCount.textContent = count ?? '';
    fileCount.title = countLabel;
    if (fileCount.parentElement !== activeTab) activeTab.append(fileCount);
    files.setAttribute('aria-labelledby', activeTab.id);
    if (restoreFocus) activeTab.focus();
  }

  const pickTitle = $('worktree-pick-title');
  const pickControls = $('worktree-pick-controls');
  const pickSearch = $('worktree-pick-search');
  const pickAll = $('worktree-pick-all');
  const pickFooter = $('worktree-pick-footer');
  const pickAccept = $('worktree-pick-accept');
  const pickAmend = $('worktree-pick-amend');
  let worktreePick;
  const pickFolders = new Map();

  function updateWorktreeCount() {
    const { packet, selected, visible } = worktreePick;
    const count = selected.size;
    const atLimit = count >= packet.limit;
    $('worktree-pick-count').textContent = t('history.worktreePickedCount', { count, total: packet.files.length });
    pickAccept.disabled = pickAmend.disabled = !count;
    $('worktree-pick-hint').textContent = atLimit ? packet.limitHint : packet.hint;
    const matching = visible.reduce((total, file) => total + Number(selected.has(file.id)), 0);
    const clear = matching > 0 && (matching === visible.length || atLimit);
    pickAll.dataset.clear = String(clear);
    pickAll.textContent = t(clear ? 'history.worktreeDeselectAll' : 'history.worktreeSelectAll');
    pickAll.disabled = !visible.length || (atLimit && !matching);
    for (const checkbox of files.querySelectorAll('[data-pick-file]')) {
      checkbox.checked = selected.has(checkbox.dataset.pickFile);
      checkbox.disabled = atLimit && !checkbox.checked;
    }
    for (const [checkbox, ids] of pickFolders) {
      let checked = 0;
      for (const id of ids) if (selected.has(id)) checked++;
      checkbox.checked = checked === ids.length;
      checkbox.indeterminate = checked > 0 && !checkbox.checked;
      checkbox.disabled = atLimit && !checked;
    }
  }

  function setWorktreeSelection(ids, check) {
    const { selected, packet } = worktreePick;
    for (const id of ids) {
      if (!check) selected.delete(id);
      else if (selected.size < packet.limit) selected.add(id);
      else break;
    }
    updateWorktreeCount();
  }

  function worktreeFolderCheckbox(folder, list, key) {
    const ids = [];
    const collect = node => {
      if (node.dirs) node.entries.forEach(collect);
      else ids.push(list[node.index].id);
    };
    collect(folder); // Include collapsed and not-yet-rendered descendants of the filtered tree.
    const checkbox = el('input', 'worktree-pick-folder-checkbox');
    checkbox.type = 'checkbox';
    checkbox.dataset.pickFolder = key;
    checkbox.setAttribute('aria-label', t('history.worktreeSelectFolder', { path: folder.iconPath }));
    checkbox.addEventListener('click', event => event.stopPropagation());
    checkbox.addEventListener('change', () => setWorktreeSelection(ids, checkbox.checked));
    pickFolders.set(checkbox, ids);
    return checkbox;
  }

  function worktreePickRow(file, _source, depth) {
    const { packet } = worktreePick;
    const inTree = depth !== undefined;
    const path = file.from ? `${file.from} → ${file.path}` : file.path;
    const title = `${path} · ${file.description}`;
    const row = el('div', `file-row worktree-pick-row${inTree ? ' tree-file' : ''}`, undefined, title);
    if (inTree) row.style.setProperty('--tree-depth', depth);
    const label = el('label', 'worktree-pick-label');
    const checkbox = el('input');
    checkbox.type = 'checkbox';
    checkbox.dataset.pickFile = file.id;
    checkbox.setAttribute('aria-label', title);
    checkbox.addEventListener('change', () => setWorktreeSelection([file.id], checkbox.checked));
    label.append(checkbox);
    const icon = fileIcons.icon(file.path, false);
    if (icon) label.append(icon);
    label.append(fileLabel(file, inTree), el('span', 'worktree-pick-status muted ellipsis', file.description));
    const preview = button('link worktree-pick-preview', t('command.showDiff'), () => send('panelSelection', {
      action: 'preview', id: packet.id, value: file.id
    }));
    preview.dataset.previewFile = file.id;
    preview.setAttribute('aria-label', `${t('command.showDiff')} · ${path}`);
    row.append(label, preview);
    return row;
  }

  function renderWorktreeFiles() {
    const { visible, limit } = worktreePick;
    const root = document.createDocumentFragment();
    pickFolders.clear();
    if (visible.length) renderFileBatch(root, visible, 'worktree-pick', '', limit, () => {
      worktreePick.limit += FILE_BATCH;
      renderFiles();
    }, worktreePickRow, worktreeFolderCheckbox);
    else root.append(el('div', 'empty muted', t('history.noMatchingOptions')));
    const offset = files.dataset.tab === 'worktree-pick' ? files.scrollTop : 0;
    const dataset = document.activeElement?.dataset;
    files.replaceChildren(root);
    files.dataset.tab = 'worktree-pick';
    files.setAttribute('role', 'group');
    files.setAttribute('aria-labelledby', pickTitle.id);
    files.scrollTop = offset;
    for (const [property, attr] of [['pickFile', 'pick-file'], ['pickFolder', 'pick-folder'],
      ['previewFile', 'preview-file'], ['fileFolder', 'file-folder']]) {
      if (dataset?.[property]) files.querySelector(`[data-${attr}="${CSS.escape(dataset[property])}"]`)?.focus({ preventScroll: true });
    }
    updateWorktreeCount();
  }

  function showWorktreePick(packet, restore = true) {
    const next = packet?.kind === 'files' ? packet : undefined;
    if (next?.id === worktreePick?.packet.id) return false;
    if (next) {
      const previous = worktreePick?.previous ?? { focus: document.activeElement, pane: panes.dataset.pane,
        side: workbench.dataset.side, scroll: files.scrollTop };
      worktreePick = { packet: next, previous, selected: new Set(), visible: next.files, limit: FILE_BATCH };
      pickTitle.textContent = next.title;
      $('worktree-pick-context').textContent = $('worktree-pick-context').title = next.detail;
      pickSearch.value = '';
      pickAccept.textContent = next.accept;
      pickAmend.hidden = !next.amend;
      pickAmend.textContent = next.amend ?? '';
      pickTitle.hidden = pickControls.hidden = pickFooter.hidden = false;
      $('file-tabs').hidden = $('snapshot-caption').hidden = true;
      showWorkbenchSide('history');
      setPane('files');
      renderFiles();
      renderDetail();
      pickSearch.focus();
    } else {
      const { previous } = worktreePick;
      worktreePick = undefined;
      pickFolders.clear();
      clearFileTreeOverrides('worktree-pick');
      state.directoryDefaults.delete('worktree-pick');
      pickTitle.hidden = pickControls.hidden = pickFooter.hidden = true;
      $('file-tabs').hidden = false;
      files.setAttribute('role', 'tabpanel');
      if (restore) {
        showWorkbenchSide(previous.side);
        setPane(previous.pane);
      }
      renderFiles();
      renderDetail();
      if (restore) {
        files.scrollTop = previous.scroll;
        previous.focus?.focus({ preventScroll: true });
      }
    }
    return true;
  }

  function finishWorktreePick(action, amend = false) {
    if (!worktreePick || (action === 'accept' && !worktreePick.selected.size)) return;
    send('panelSelection', { id: worktreePick.packet.id, action, value: { amend, ids: [...worktreePick.selected] } });
  }

  $('worktree-pick-cancel').addEventListener('click', () => finishWorktreePick('cancel'));
  pickAccept.addEventListener('click', () => finishWorktreePick('accept'));
  pickAmend.addEventListener('click', () => finishWorktreePick('accept', true));
  pickAll.addEventListener('click', () => {
    if (!worktreePick) return;
    setWorktreeSelection(sortedFiles(worktreePick.visible).map(file => file.id), pickAll.dataset.clear !== 'true');
  });
  function searchWorktreePick() {
    if (!worktreePick) return;
    const query = pickSearch.value.trim().toLowerCase();
    const { packet } = worktreePick;
    worktreePick.visible = query ? packet.files.filter(file => [file.path, file.from, file.description]
      .some(value => value?.toLowerCase().includes(query))) : packet.files;
    worktreePick.limit = FILE_BATCH;
    files.scrollTop = 0;
    renderFiles();
  }
  pickSearch.addEventListener('input', event => { if (!event.isComposing) searchWorktreePick(); });
  pickSearch.addEventListener('compositionend', searchWorktreePick);
  $('file-pane').addEventListener('keydown', event => {
    if (!worktreePick || event.isComposing || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    finishWorktreePick('cancel');
  });

  function renderFiles() {
    filePagination.disconnect();
    filePageEnds.clear();
    const { selection, comparison, meta, treeOptions } = state;
    const indent = Number(treeOptions?.indent);
    files.style.setProperty('--tree-indent', `${Number.isFinite(indent) ? Math.max(0, Math.min(indent, 40)) : 8}px`);
    files.dataset.indentGuides = treeOptions?.guides ?? 'onHover';
    files.classList.toggle('hide-tree-arrows', fileIcons.hidesArrows);
    files.classList.toggle('align-tree-icons', Boolean(fileIcons.alignFileIconsWithArrows));
    const layoutLabel = t(state.filesLayout === 'tree' ? 'history.viewList' : 'history.viewTree');
    fileLayout.title = layoutLabel;
    fileLayout.setAttribute('aria-label', layoutLabel);
    fileLayout.lastElementChild.textContent = layoutLabel;
    fileLayout.firstElementChild.className = `codicon codicon-${state.filesLayout === 'tree' ? 'list-flat' : 'list-tree'}`;
    fileLayout.disabled = Boolean(meta.message);
    expandFiles.hidden = collapseFiles.hidden = state.filesLayout !== 'tree';
    if (worktreePick) {
      expandFiles.disabled = collapseFiles.disabled = !hasFileDirectories(worktreePick.visible);
      renderWorktreeFiles();
      return;
    }
    const snapshot = Boolean(meta.compare && state.snapshot);
    const workingTree = Boolean(meta.compare?.workingTree);
    const multi = !snapshot && selection.selected?.length > 1;
    const packet = snapshot ? comparison : selection;
    const list = packet?.files || [];
    const merge = !snapshot && !multi && selection.detail?.parents.length > 1;
    const currentTab = snapshot ? 'snapshot' : 'commit';
    const parentGroups = merge ? selection.parentGroups || [] : [];
    expandFiles.disabled = collapseFiles.disabled = Boolean(meta.message) || (!parentGroups.length && !hasFileDirectories(list));
    state.filesById = new Map(list.map(file => [file.id, file]));
    for (const group of parentGroups) for (const file of group.files) state.filesById.set(file.id, file);
    const active = document.activeElement;
    const restoreFocus = active !== files && files.contains(active);
    const { fileId: focusedFile, fileFolder: focusedFolder } = active?.dataset || {};
    const count = !meta.message && !packet?.selectionOverLimit && packet?.files ? list.length : undefined;
    const countLabel = count === undefined ? '' : multi
      ? t('history.combinedSummary', { selected: selection.selected.length, count })
      : countText('history.fileCount', count);
    renderFileTabs(Boolean(meta.compare), snapshot, count, countLabel);
    const caption = $('snapshot-caption');
    caption.hidden = !snapshot || Boolean(meta.message);
    if (caption.hidden) {
      caption.textContent = '';
      caption.removeAttribute('title');
    } else {
      const label = endpoint => endpoint.worktree ? endpoint.label : short(endpoint.oid);
      caption.textContent = `${label(meta.compare.left)} → ${label(meta.compare.right)}`;
      caption.title = t(workingTree ? 'history.worktreeNote' : 'history.snapshotNote');
    }
    const root = document.createDocumentFragment();
    const status = (text, retry, cls = 'muted') => root.append(el('div', `empty ${cls}`, text),
      ...(retry ? [button('link retry', t('history.retry'), () => send(retry))] : []));
    if (meta.message) status(t('history.waitForRepository'));
    else {
      if (packet?.loading || (snapshot && !packet)) status(multi
        ? t('history.loadingSelection', { processed: packet.processed, total: packet.total }) : t('history.loadingFiles'));
      else if (snapshot && packet?.error) status(packet.error, 'retryComparison', 'error');
      else if (!snapshot && packet?.selectionOverLimit) status(t('history.combinedSelectionLimit', {
        selected: selection.selected.length, count: packet.selectionOverLimit
      }));
      else {
        if (!snapshot && packet?.failures?.length) status(t('history.partialSelection', { detail: packet.failures.join('\n') }), 'retrySelection', 'error');
        if (list.length) {
          renderFileBatch(root, list, currentTab, '', state.limit, () => { state.limit += FILE_BATCH; renderFiles(); });
        } else if (!packet?.failures?.length) {
          if (snapshot) status(t(workingTree ? 'history.noWorktreeChanges' : 'history.noSnapshotChanges'));
          else if (multi) status(t('history.noSelectedChanges'));
          else status(t(merge ? 'history.noMergedConflicts' : selection.focus ? 'history.noCommitChanges' : 'history.chooseCommit'));
        }
        for (const group of parentGroups) renderParentGroup(root, group);
      }
    }
    const offset = files.dataset.tab === currentTab ? files.scrollTop : 0;
    files.replaceChildren(root);
    files.dataset.tab = currentTab;
    files.scrollTop = offset;
    if (restoreFocus) {
      const target = focusedFile ? files.querySelector(`[data-file-id="${CSS.escape(focusedFile)}"]`)
        : focusedFolder && files.querySelector(`[data-file-folder="${CSS.escape(focusedFolder)}"]`);
      (target || files).focus({ preventScroll: true });
    }
  }

  detailTitle.addEventListener('click', () => {
    const expanded = detailBody.hidden;
    detailBody.hidden = !expanded;
    detailTitle.setAttribute('aria-expanded', String(expanded));
    detailTitle.firstElementChild.replaceWith(codicon(expanded ? 'chevron-down' : 'chevron-right', 'detail-chevron'));
  });

  function renderDetail() {
    const { detail, loading, focus, selected } = state.selection;
    const multi = (selected?.length || 0) > 1;
    const hidden = Boolean(worktreePick) || multi || Boolean(state.rowsByOid.get(focus)?.worktree || (state.meta.compare && (state.snapshot || !detail)));
    const offset = details.dataset.oid === detail?.oid ? detailBody.scrollTop : 0;
    details.dataset.oid = detail?.oid || '';
    details.hidden = hidden;
    const detailTab = paneControls.find(tab => tab.dataset.pane === 'details');
    detailTab.hidden = hidden;
    if (hidden && panes.dataset.pane === 'details') setPane('files');
    detailBody.replaceChildren();
    if (hidden) return;
    if (!detail || state.meta.message) {
      detailBody.append(el('p', 'muted', t(focus && loading && !state.meta.message ? 'history.loadingDetails' : 'history.chooseCommit')));
      return;
    }
    const props = el('dl', 'detail-meta');
    for (const [key, value, cls] of [
      ['history.commit', detail.oid, 'mono'], ['history.author', detail.author || '—'],
      ['history.time', commitTime(detail.date).precise, 'mono'],
      ['history.parents', detail.parents.join('\n') || t(detail.shallowBoundary ? 'history.parentsMissing' : 'history.noParents'), 'mono']
    ]) props.append(el('dt', '', t(key)), el('dd', cls, value));
    detailBody.append(el('pre', 'message', detail.message || t('history.noMessage')), props);
    if (detail.parents.length > 1) detailBody.append(el('p', 'muted', t('history.mergeDiffNote')));
    detailBody.scrollTop = offset;
  }

  function setPane(pane) {
    panes.dataset.pane = pane;
    paneControls.forEach(control => press(control, control.dataset.pane === pane));
    onViewport();
  }

  const editDialog = $('edit-dialog');
  const editMessage = $('edit-message');
  const editSubmit = $('submit-edit');
  const editError = $('edit-error');
  let editPacket;

  function updateEditValidity() {
    const { value } = editMessage;
    const max = editPacket?.singleLineBytes;
    const invalid = max && (/[\0\r\n]/.test(value) || new TextEncoder().encode(value).byteLength > max);
    editError.textContent = invalid ? editPacket.invalidMessage : '';
    editError.hidden = !invalid;
    editMessage.setAttribute('aria-invalid', String(Boolean(invalid)));
    editSubmit.disabled = Boolean(invalid || (!max && !value.trim()));
  }

  function renderEdit(packet) {
    if (!packet) {
      editPacket = undefined;
      editMessage.value = '';
      if (editDialog.open) editDialog.close();
      return;
    }
    if (editPacket?.id === packet.id) return;
    editPacket = packet;
    $('edit-title').textContent = packet.title;
    $('edit-context').textContent = packet.label;
    for (const [id, text] of [['edit-warning', packet.warning], ['edit-hint', packet.hint]]) {
      $(id).textContent = text ?? '';
      $(id).hidden = !text;
    }
    $('edit-message-label').textContent = packet.messageLabel;
    editSubmit.textContent = packet.submit;
    editMessage.required = !packet.singleLineBytes;
    editMessage.value = packet.value;
    updateEditValidity();
    if (!editDialog.open) editDialog.showModal();
    editMessage.focus();
  }

  function finishEdit(save) {
    if (!editPacket) return;
    send('finishEdit', { id: editPacket.id, value: save ? editMessage.value : undefined });
  }

  $('edit-form').addEventListener('submit', event => { event.preventDefault(); if (!editSubmit.disabled) finishEdit(true); });
  $('cancel-edit').addEventListener('click', () => finishEdit(false));
  editDialog.addEventListener('cancel', event => { event.preventDefault(); finishEdit(false); });
  editMessage.addEventListener('input', updateEditValidity);

  function clearFileSelection(source) {
    state.selectedFiles[source].clear();
    delete state.anchors[source];
  }

  // Handle shortcuts only in the focused list; editable controls keep VS Code's native behavior.
  document.addEventListener('keydown', event => {
    const target = document.activeElement;
    if (event.defaultPrevented || event.isComposing || target?.isContentEditable || target?.closest('input, textarea, select, dialog')) return;
    const modified = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
    const plain = !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
    const key = event.key.toLowerCase();
    const all = modified && key === 'a', copy = modified && key === 'c';
    const clear = plain && key === 'escape', edit = plain && key === 'f2', editSource = plain && key === 'f4';
    if (!all && !copy && !clear && !edit && !editSource) return;
    const inLog = scroll.contains(target), inFiles = files.contains(target);
    const source = inLog ? 'log' : inFiles ? files.dataset.tab : undefined;
    if (source === 'worktree-pick') return;
    if ((edit && !inLog) || (editSource && !inFiles)) return;
    if (copy && !(inLog ? state.selectedCommits.size : state.selectedFiles[source]?.size)) return;
    if (all || clear) window.getSelection()?.removeAllRanges();
    if (!inLog && !inFiles) return;
    event.preventDefault();
    // Prevent the Webview window from also forwarding the shortcut to the workbench.
    event.stopPropagation();
    if (event.repeat) return;
    if (editSource) {
      const selected = state.selectedFiles[source];
      const id = target.closest('.file-row')?.dataset.fileId ?? (selected?.size === 1 ? selected.values().next().value : undefined);
      const file = state.filesById.get(id);
      if (file && !file.ambiguous && (state.fileMenus.get(id) ?? file.sourceCandidate)) {
        send('editFileSource', { context: { ...baseContext('file'), gbSource: source, gbToken: id } });
      }
      return;
    }
    if (copy) return send('copySelection', { source, revision: state.selection.revision });
    if (edit) {
      const [oid] = state.selectedCommits;
      const row = state.rowsByOid.get(oid);
      if (state.selectedCommits.size === 1 && row && !row.worktree) {
        send('editSelectedCommit', { context: { ...baseContext('commit'), gbOid: oid } });
      }
      return;
    }
    if (inLog) {
      if (all && state.meta.compare) showFileTab(false);
      if (all) send('selectAllCommits', { focusedOid: target.closest('.commit-row')?.dataset.oid });
      else send('clearCommits');
    } else {
      if (!source) return;
      const anchor = all && target.closest('.file-row')?.dataset.fileId;
      if (anchor) state.anchors[source] = anchor;
      else delete state.anchors[source];
      updateFileSelection(source, new Set(all ? state.filesById.keys() : []));
    }
  });

  for (const list of [scroll, files]) list.addEventListener('click', event => {
    if (!event.target.closest('button, summary, a') && window.getSelection()?.isCollapsed) list.focus({ preventScroll: true });
  });

  for (const [id, intent] of Object.entries({ range: 'chooseRange', target: 'chooseTarget', refresh: 'refresh',
    swap: 'swap', 'exit-compare': 'exitComparison' })) {
    const control = $(id);
    control.addEventListener('click', () => { if (!panelChoice.toggle(control)) send(intent); });
  }
  const hasFileDirectories = list => list.some(file => file.path.includes('/'));

  function clearFileTreeOverrides(source) {
    for (const key of state.directories.keys()) if (key.startsWith(`${source}:`)) state.directories.delete(key);
  }

  function setFileTreeOpen(open) {
    const source = files.dataset.tab;
    if (state.filesLayout !== 'tree' || !source) return;
    state.directoryDefaults.set(source, open);
    clearFileTreeOverrides(source);
    if (source === 'commit') for (const view of state.parentViews.values()) view.open = open;
    renderFiles();
  }

  expandFiles.addEventListener('click', () => setFileTreeOpen(true));
  collapseFiles.addEventListener('click', () => setFileTreeOpen(false));
  fileLayout.addEventListener('click', () => {
    state.filesLayout = state.filesLayout === 'tree' ? 'list' : 'tree';
    send('filesLayout', { layout: state.filesLayout });
    renderFiles();
  });
  function showFileTab(snapshot) {
    if (state.snapshot === snapshot) return;
    state.snapshot = snapshot;
    state.limit = FILE_BATCH;
    for (const source of ['commit', 'snapshot']) {
      clearFileSelection(source);
      send('selectFiles', { source, ids: [] });
    }
    renderFiles();
    renderDetail();
  }

  for (const [index, tab] of fileTabs.entries()) {
    tab.addEventListener('click', () => showFileTab(tab === diffTab));
    tab.addEventListener('keydown', event => {
      if (diffTab.hidden || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
      let next;
      if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = fileTabs.length - 1;
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') next = 1 - index;
      else return;
      event.preventDefault();
      event.stopPropagation();
      const nextTab = fileTabs[next];
      showFileTab(nextTab === diffTab);
      nextTab.focus();
    });
  }
  paneControls.forEach(control => control.addEventListener('click', () => setPane(control.dataset.pane)));
  scroll.addEventListener('scroll', onViewport, { passive: true });
  new ResizeObserver(onViewport).observe(scroll);

  function dragSplit(handle, container, property, min, max) {
    handle.addEventListener('pointerdown', event => {
      if (event.button === 0) { handle.setPointerCapture(event.pointerId); event.preventDefault(); }
    });
    handle.addEventListener('pointermove', event => {
      if (!handle.hasPointerCapture(event.pointerId)) return;
      const { left, width } = container.getBoundingClientRect();
      const position = Math.max(min, Math.min(width - max, event.clientX - left));
      container.style.setProperty(property, `${position / width * 100}%`);
    });
  }
  dragSplit(splitter, panes, '--split', 260, 255);
  const workbench = $('workbench');
  dragSplit($('branch-splitter'), workbench, '--branch-width', 150, 365);
  const sides = [...document.querySelectorAll('[data-workbench-side]')];
  function showWorkbenchSide(side) {
    workbench.dataset.side = side;
    for (const item of sides) press(item, item.dataset.workbenchSide === side);
  }
  for (const control of sides) control.addEventListener('click', () => showWorkbenchSide(control.dataset.workbenchSide));

  function renderPanelSelection(packet, restore) {
    showWorktreePick(packet, restore);
    panelChoice.show(packet);
  }

  window.addEventListener('message', ({ data: packet }) => {
    if (!packet || !Number.isInteger(packet.generation)) return;
    const { type, payload, generation, repoId } = packet;
    if (type === 'fileIcons') { fileIcons.update(payload); return; }
    if (type === 'reset') {
      if (generation < state.generation) return;
      const comparing = isComparing(payload.meta);
      const syncFilter = !state.generation || repoId !== state.repoId || comparing !== isComparing(state.meta);
      if (generation !== state.generation || repoId !== state.repoId) {
        const nextMode = payload.meta.compare;
        const keepSnapshot = payload.keepSnapshot && state.repoId === repoId;
        if (!keepSnapshot) state.snapshot = Boolean(nextMode);
        for (const key of state.directories.keys()) {
          if (!keepSnapshot || !key.startsWith('snapshot:')) state.directories.delete(key);
        }
        for (const source of state.directoryDefaults.keys()) {
          if (!keepSnapshot || source !== 'snapshot') state.directoryDefaults.delete(source);
        }
        state.parentViews.clear();
        state.fileMenus.clear();
        clearFileSelection('commit');
        if (!keepSnapshot) clearFileSelection('snapshot');
        if (!keepSnapshot || !state.snapshot) {
          state.limit = FILE_BATCH;
          files.scrollTop = 0;
        }
        scroll.scrollTop = 0;
        painted = '';
        if (!keepSnapshot) setPane('log');
      }
      Object.assign(state, payload, { generation, repoId, pageIntent: false, comparison: payload.comparison });
      fileIcons.setOptions(payload.treeOptions ?? {});
      state.badges = new Map(payload.meta.badges);
      state.rowsByOid = new Map(state.rows.map(row => [row.oid, row]));
      state.known = new Set(state.rowsByOid.keys());
      buildEntries();
      state.selectedCommits = new Set(state.selection.selected);
      historyFilter.reset(state.page.filter, syncFilter);
      renderEdit(payload.editPrompt);
    } else {
      if (generation !== state.generation || repoId !== state.repoId) return;
      switch (type) {
        case 'branches': renderBranches(payload); return;
        case 'historyPaths': historyFilter.suggestions(payload); return;
        case 'append':
          for (const row of payload) { state.rows.push(row); state.known.add(row.oid); state.rowsByOid.set(row.oid, row); }
          buildEntries();
          break;
        case 'meta': {
          const changedMode = isComparing(payload) !== isComparing(state.meta);
          state.meta = payload;
          if (changedMode) historyFilter.reset(state.page.filter, true);
          state.badges = new Map(payload.badges);
          // Worktree changes can make a previously missing path available.
          state.fileMenus.clear();
          break;
        }
        case 'page': {
          const sizeChanged = state.page.hasMore !== payload.hasMore ||
            ['left', 'right'].some(side => state.page.sideHasMore?.[side] !== payload.sideHasMore?.[side]);
          state.page = payload;
          state.pageIntent = false;
          if (sizeChanged) buildEntries();
          break;
        }
        case 'groupVisibility':
          if (!state.meta.compare) return;
          state.meta.compare.collapsed = payload;
          buildEntries();
          renderRows(true);
          onViewport();
          return;
        case 'comparison':
          for (const file of state.comparison?.files ?? []) state.fileMenus.delete(file.id);
          state.comparison = payload;
          buildEntries();
          clearFileSelection('snapshot');
          if (payload.selectedFiles) state.selectedFiles.snapshot = new Set(payload.selectedFiles);
          else if (state.snapshot) state.limit = FILE_BATCH;
          break;
        case 'selection': {
          if (payload.revision < state.selection.revision) return;
          if (payload.revision !== state.selection.revision) {
            for (const file of state.selection.files ?? []) state.fileMenus.delete(file.id);
            for (const group of state.selection.parentGroups ?? []) {
              for (const file of group.files) state.fileMenus.delete(file.id);
            }
            state.parentViews.clear();
            clearFileSelection('commit');
            if (payload.selectedFiles) state.selectedFiles.commit = new Set(payload.selectedFiles);
            else if (!state.snapshot) state.limit = FILE_BATCH;
          }
          state.selection = payload;
          state.selectedCommits = new Set(payload.selected);
          break;
        }
        case 'fileTreeOptions':
          state.treeOptions = payload;
          fileIcons.setOptions(payload);
          renderFiles();
          return;
        case 'fileMenu': state.fileMenus.set(payload.token, payload.editSource); return;
        case 'showHistoryPane': showWorkbenchSide('history'); return;
        case 'panelSelection': renderPanelSelection(payload); return;
        case 'editPrompt': renderEdit(payload); return;
        default: return;
      }
    }
    if (type === 'reset' || type === 'meta') renderBranches(state.meta.branches);
    renderHeader();
    renderRows(true);
    renderLogStatus();
    if (type === 'reset' || type === 'meta' || (type === 'selection' && !state.snapshot) || (type === 'comparison' && state.snapshot)) renderFiles();
    if (type === 'reset' || type === 'meta' || type === 'selection') renderDetail();
    if (type === 'reset') renderPanelSelection(payload.panelSelection, false);
    panelChoice.place();
    onViewport();
  });

  renderHeader();
  renderLogStatus();
  vscode.postMessage({ type: 'ready' });
})();
