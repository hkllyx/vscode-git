(() => {
  'use strict';

  globalThis.gitBranchCreatePanelChoice = ({ el, codicon, t, send, popup, findAnchor }) => {
    const title = popup.querySelector('h2');
    const search = popup.querySelector('input');
    const list = popup.querySelector('[role=listbox]');
    let packet, anchor, active, rows;

    function place() {
      if (!packet) return;
      const next = findAnchor(packet.anchor);
      if (next !== anchor) {
        anchor?.setAttribute('aria-expanded', 'false');
        anchor = next;
        anchor?.setAttribute('aria-expanded', 'true');
      }
      if (!anchor?.getClientRects().length) return close('cancel');
      const bounds = anchor.getBoundingClientRect();
      const below = window.innerHeight - bounds.bottom - 7;
      const above = bounds.top - 7;
      const compact = Math.max(below, above) < 115;
      const down = below >= 155 || below >= above;
      popup.style.maxHeight = `${Math.max(0, compact ? window.innerHeight - 8 : down ? below : above)}px`;
      if (bounds.bottom <= 0 || bounds.top >= window.innerHeight) return close('cancel');
      popup.style.setProperty('--choice-min-width', `${Math.max(bounds.width, packet.search ? 390 : 270)}px`);
      const { width, height } = popup.getBoundingClientRect();
      popup.style.left = `${Math.max(4, Math.min(bounds.left, window.innerWidth - width - 4))}px`;
      popup.style.top = `${compact ? 4 : down ? bounds.bottom + 3 : Math.max(4, bounds.top - height - 3)}px`;
    }

    function clear(focus) {
      packet = undefined;
      popup.hidden = true;
      search.removeAttribute('aria-activedescendant');
      list.removeAttribute('aria-activedescendant');
      anchor?.setAttribute('aria-expanded', 'false');
      if (focus) anchor?.focus({ preventScroll: true });
      anchor = undefined;
    }

    function close(action, value, focus = false) {
      if (!packet) return;
      send('panelSelection', { id: packet.id, action, value });
      clear(focus);
    }

    function highlight(index, reveal = false) {
      rows.get(active)?.setAttribute('aria-selected', 'false');
      active = index;
      const row = rows.get(active);
      const control = packet.search ? search : list;
      if (!row) { control.removeAttribute('aria-activedescendant'); return; }
      row.setAttribute('aria-selected', 'true');
      control.setAttribute('aria-activedescendant', row.id);
      if (reveal) row.scrollIntoView({ block: 'nearest' });
    }

    function render() {
      const query = search.value.toLowerCase().trim();
      const root = document.createDocumentFragment();
      rows = new Map();
      let section;
      for (const [index, item] of packet.items.entries()) {
        if (item.separator) { section = item.label; continue; }
        const { label, description, detail, icon, disabled } = item;
        if (query && ![label, description, detail].some(value => value?.toLowerCase().includes(query))) continue;
        if (section) { root.append(el('div', 'choice-section muted', section)); section = undefined; }
        const row = el('div', 'choice-option', undefined, [label, description, detail].filter(Boolean).join('\n'));
        row.id = `panel-option-${index}`;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        if (icon) row.append(codicon(icon));
        const content = el('div', 'choice-content');
        const text = el('div', 'choice-text');
        text.append(el('span', 'ellipsis', label));
        if (detail) text.append(el('small', 'ellipsis muted', detail));
        content.append(text);
        if (description) content.append(el('span', 'choice-description ellipsis muted', description));
        row.append(content);
        if (index === packet.marked) {
          row.setAttribute('aria-current', 'true');
          const marker = el('span', 'choice-marker', '✓');
          marker.setAttribute('aria-hidden', 'true');
          row.append(marker);
        }
        if (disabled) row.setAttribute('aria-disabled', 'true');
        else {
          rows.set(index, row);
          row.addEventListener('click', () => close('accept', index, true));
        }
        root.append(row);
      }
      if (!root.hasChildNodes()) root.append(el('div', 'choice-section muted', t('history.noMatchingOptions')));
      list.replaceChildren(root);
      place();
      if (packet) highlight(rows.has(active) ? active : rows.keys().next().value, true);
    }

    search.addEventListener('input', event => { if (packet && !event.isComposing) render(); });
    search.addEventListener('compositionend', () => { if (packet) render(); });
    popup.addEventListener('keydown', event => {
      if (!packet || event.isComposing) return;
      const keys = [...rows.keys()];
      const index = keys.indexOf(active);
      switch (event.key) {
        case 'Escape': close('cancel', undefined, true); break;
        case 'Tab': close('cancel', undefined, true); return;
        case 'Enter': if (rows.has(active)) close('accept', active, true); break;
        case 'ArrowDown': highlight(keys[Math.min(keys.length - 1, index + 1)], true); break;
        case 'ArrowUp': highlight(keys[Math.max(0, index - 1)], true); break;
        case 'Home': if (packet.search) return; highlight(keys[0], true); break;
        case 'End': if (packet.search) return; highlight(keys.at(-1), true); break;
        default: return;
      }
      event.preventDefault();
      event.stopPropagation();
    });
    document.addEventListener('pointerdown', event => {
      if (!packet || popup.contains(event.target) || anchor?.contains(event.target)) return;
      close('cancel');
    });
    window.addEventListener('resize', place);
    document.addEventListener('scroll', event => { if (!popup.contains(event.target)) place(); }, true);

    return {
      show(next) {
        if (!next || next.kind !== 'choice') { clear(false); return; }
        if (next.id === packet?.id) return;
        clear(false);
        packet = next;
        active = next.active;
        popup.hidden = false;
        title.textContent = next.title;
        search.value = '';
        search.hidden = !next.search;
        render();
        if (packet) (next.search ? search : list).focus({ preventScroll: true });
      },
      toggle(control) {
        if (!packet || control !== anchor) return false;
        close('cancel', undefined, true);
        return true;
      },
      place
    };
  };
})();
