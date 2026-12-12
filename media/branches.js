(() => {
  'use strict';

  globalThis.gitBranchCreateBranches = ({ el, button, codicon, t, send, toolbar, list, toggleChoice }) => {
    let current, selected, tabStop;
    const collapsed = new Set();
    const rows = new Map();
    const toolbarAction = action => send('branchToolbar', { action });
    const itemAction = (action, ref) => send('branchAction', { action, ref, revision: current.revision });
    const addAction = (parent, action, icon, fallback) => {
      const label = t(`command.${action}`);
      const control = button(icon ? 'toolbar-action' : 'branch-option', icon ? undefined : label, () => {
        options.open = false;
        toolbarAction(action);
      }, label);
      control.setAttribute('aria-label', label);
      if (icon) control.append(codicon(icon), el('span', 'icon-label', fallback));
      parent.append(control);
      return control;
    };
    const chooseLabel = t('command.selectRepository');
    const chooseName = el('span', 'ellipsis', chooseLabel);
    const choose = button('control range', undefined, () => { if (!toggleChoice(choose)) toolbarAction('selectRepository'); }, chooseLabel);
    choose.id = 'repository-choice';
    choose.setAttribute('aria-haspopup', 'dialog');
    choose.setAttribute('aria-expanded', 'false');
    choose.setAttribute('aria-controls', 'panel-choice');
    choose.append(codicon('repo'), chooseName);
    choose.disabled = true;
    const tools = el('div', 'toolbar-actions branch-tools');
    const options = el('details', 'branch-options');
    const summary = el('summary', 'toolbar-action', undefined, t('branch.actions'));
    summary.setAttribute('aria-label', t('branch.actions'));
    summary.append(codicon('gear'), el('span', 'icon-label', '⚙'));
    const optionList = el('div', 'branch-option-list');
    options.append(summary, optionList);
    const fetch = addAction(tools, 'fetchAll', 'cloud-download', '↓');
    tools.append(options);
    toolbar.append(choose, tools);
    const showTags = addAction(optionList, 'showTags');
    const hideTags = addAction(optionList, 'hideTags');
    options.addEventListener('keydown', event => {
      if (event.key === 'Escape' && options.open) { options.open = false; summary.focus(); }
    });
    options.addEventListener('focusout', event => { if (!options.contains(event.relatedTarget)) options.open = false; });

    function select(ref, focus = false) {
      rows.get(selected)?.removeAttribute('aria-current');
      selected = ref;
      const row = rows.get(ref);
      row?.setAttribute('aria-current', 'true');
      updateTabStop();
      if (focus) row?.focus();
    }

    const isVisible = row => row && !row.closest('details:not([open])');
    const canOpenHistory = kind => kind && kind !== 'tagobject';
    function updateTabStop() {
      const preferred = rows.get(selected);
      if (tabStop) tabStop.tabIndex = -1;
      tabStop = isVisible(preferred) ? preferred : rows.values().next().value;
      if (tabStop) tabStop.tabIndex = 0;
    }

    function rowFor(item) {
      const { ref, kind, label, icon, description, tooltip, accessibleLabel, trackingBadge, favorite } = item;
      const row = button('branch-row', undefined, () => select(ref), tooltip);
      row.tabIndex = -1;
      row.dataset.branchRef = ref;
      row.dataset.branchKind = kind ?? '';
      row.setAttribute('aria-label', [accessibleLabel || label, !accessibleLabel && description, trackingBadge].filter(Boolean).join(' '));
      if (icon) row.append(codicon(icon, 'branch-icon'));
      row.append(el('span', 'ellipsis', label));
      if (favorite) row.append(codicon('star-full', 'favorite-icon'));
      if (description) row.append(el('span', 'branch-description', description));
      if (trackingBadge) row.append(el('span', 'count-badge tracking-badge', trackingBadge));
      if (kind) {
        row.dataset.vscodeContext = JSON.stringify({ preventDefaultContextMenuItems: true, gbArea: 'branch',
          gbBranchKind: kind, gbBranchFavorite: Boolean(favorite), gbRepo: current.repoId, gbBranchRevision: current.revision, gbRef: ref });
        if (canOpenHistory(kind)) row.addEventListener('dblclick', () => itemAction('openHistory', ref));
        row.addEventListener('contextmenu', () => select(ref, true));
      }
      rows.set(ref, row);
      return row;
    }

    list.addEventListener('keydown', event => {
      const { key, ctrlKey, metaKey, altKey, shiftKey, target } = event;
      const row = target.closest('.branch-row');
      if (!row || event.isComposing || altKey || shiftKey) return;
      const { branchRef: ref, branchKind: kind } = row.dataset;
      const local = kind === 'local' || kind === 'current';
      const copyable = local || kind === 'remote' || kind === 'tag' || kind === 'tagobject';
      const action = ctrlKey || metaKey ? key.toLowerCase() === 'c' && copyable && 'copyBranchName' :
        key === 'Enter' ? canOpenHistory(kind) && 'openHistory' : key === 'F2' ? local && 'renameBranch' :
        key === 'Delete' && (kind === 'local' || kind === 'remote') && 'deleteBranch';
      if (action) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) itemAction(action, ref);
      } else if (!ctrlKey && !metaKey && ['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) {
        const visible = [...rows.values()].filter(isVisible);
        const index = visible.indexOf(row);
        const next = key === 'Home' ? visible[0] : key === 'End' ? visible.at(-1) : visible[index + (key === 'ArrowDown' ? 1 : -1)];
        event.preventDefault();
        if (next) select(next.dataset.branchRef, true);
      }
    });

    return packet => {
      if (!packet || packet.revision === current?.revision) return;
      const sameRepo = packet.repoId === current?.repoId;
      const active = list.contains(document.activeElement) ? document.activeElement.dataset : undefined;
      const scroll = sameRepo ? list.scrollTop : 0;
      if (!sameRepo) { collapsed.clear(); selected = undefined; }
      current = packet;
      choose.disabled = !packet.repository && !packet.hasChoices;
      fetch.disabled = !packet.head;
      chooseName.textContent = packet.repository || chooseLabel;
      choose.title = packet.repository || chooseLabel;
      choose.setAttribute('aria-label', packet.repository ? `${chooseLabel}: ${packet.repository}` : chooseLabel);
      showTags.hidden = Boolean(packet.showTags);
      hideTags.hidden = !showTags.hidden;
      rows.clear();
      const content = document.createDocumentFragment();
      if (packet.message) content.append(el('div', 'branch-empty muted', packet.message));
      if (packet.head) content.append(rowFor(packet.head));
      for (const section of packet.sections) {
        const group = el('details', 'branch-group');
        const label = el('summary', '', section.label);
        label.dataset.branchSection = section.kind;
        group.open = !collapsed.has(section.kind);
        group.addEventListener('toggle', () => {
          if (!group.isConnected) return;
          if (group.open) collapsed.delete(section.kind); else collapsed.add(section.kind);
          updateTabStop();
        });
        group.append(label);
        for (const item of section.rows) group.append(rowFor(item));
        if (!section.rows.length) group.append(el('div', 'branch-empty muted', t('branch.none')));
        content.append(group);
      }
      list.replaceChildren(content);
      if (rows.has(selected)) select(selected);
      else { selected = undefined; updateTabStop(); }
      list.scrollTop = scroll;
      if (sameRepo && active) {
        const focus = rows.get(active.branchRef) ?? [...list.querySelectorAll('summary')].find(node => node.dataset.branchSection === active.branchSection);
        (focus?.closest('details:not([open])')?.firstElementChild ?? focus ?? rows.get('HEAD'))?.focus({ preventScroll: true });
      }
    };
  };
})();
