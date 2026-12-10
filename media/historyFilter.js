(() => {
  'use strict';

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  const localDay = date => `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

  globalThis.gitBranchHistoryFilter = function ($, t, send, showLog) {
    const row = $('commit-filters'), toggle = $('toggle-filters'), type = $('filter-type');
    const text = $('filter-text'), dates = $('filter-time'), preset = $('filter-preset');
    const from = $('filter-from'), to = $('filter-to'), clear = $('filter-clear');
    const list = $('filter-paths'), error = $('filter-error');
    const controls = [type, text, preset, from, to, clear];
    let open = false, applied = null, desired = null, timer, pathTimer;
    let requestId = 0, active = -1, paths = [];
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

    function closePaths() {
      clearTimeout(pathTimer);
      pathTimer = undefined;
      requestId++;
      active = -1;
      paths = [];
      list.hidden = true;
      list.replaceChildren();
      if (type.value === 'path') text.setAttribute('aria-expanded', 'false');
      text.removeAttribute('aria-activedescendant');
    }
    function invalid(key) {
      error.textContent = key ? t(key) : '';
      error.hidden = !key;
    }
    function renderType() {
      const byTime = type.value === 'time', byPath = type.value === 'path';
      $('filter-text-group').hidden = byTime;
      dates.hidden = !byTime;
      const label = type.selectedOptions[0].textContent;
      text.setAttribute('aria-label', label);
      text.placeholder = label;
      text.maxLength = byPath ? 4096 : 512;
      const aria = { role: 'combobox', 'aria-controls': list.id, 'aria-autocomplete': 'list', 'aria-expanded': 'false' };
      for (const [key, value] of Object.entries(aria)) {
        if (byPath) text.setAttribute(key, value);
        else text.removeAttribute(key);
      }
    }
    function render({ ready, comparing, filter }) {
      applied = filter ?? null;
      toggle.hidden = comparing;
      toggle.disabled = !ready || comparing;
      row.hidden = comparing || !open;
      toggle.setAttribute('aria-expanded', String(!row.hidden));
      toggle.classList.toggle('filter-active', Boolean(applied));
      toggle.title = t(applied ? 'history.filterActive' : 'history.filterCommits');
      toggle.setAttribute('aria-label', toggle.title);
      for (const control of controls) control.disabled = toggle.disabled;
      if (row.hidden && (!list.hidden || pathTimer)) closePaths();
    }
    function publish(filter, delay = 0) {
      clearTimeout(timer);
      const run = () => {
        desired = filter;
        if (!toggle.disabled && !same(applied, desired)) send('setFilter', { filter: desired });
      };
      if (delay) timer = setTimeout(run, delay);
      else run();
    }
    function read() {
      const kind = type.value;
      invalid();
      if (kind === 'time') {
        if (!from.value && !to.value) return null;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(from.value) || !/^\d{4}-\d{2}-\d{2}$/.test(to.value) ||
            from.value.startsWith('0000') || to.value.startsWith('0000') || from.value > to.value) {
          invalid('history.filterInvalidTime');
          return undefined;
        }
        return { type: kind, from: from.value, to: to.value, timeZone };
      }
      const value = kind === 'path' ? text.value : text.value.trim();
      if (!value.trim()) return null;
      if (kind === 'sha' && !/^[\da-f]{1,64}$/i.test(value)) {
        invalid('history.filterInvalidSha');
        return undefined;
      }
      if (kind === 'path' && (value.startsWith('/') || /^[a-z]:[\\/]/i.test(value) || value.includes('\0') ||
          value.split('/').some(part => part === '.' || part === '..'))) {
        invalid('history.filterInvalidPath');
        return undefined;
      }
      return { type: kind, value: kind === 'sha' ? value.toLowerCase() : value };
    }
    function apply(delay) {
      clearTimeout(timer);
      const filter = read();
      if (filter !== undefined) publish(filter, delay);
    }
    function clearFields() {
      text.value = from.value = to.value = '';
      preset.value = '0';
      closePaths();
      invalid();
    }
    function reset(filter, resetDraft) {
      applied = filter ?? null;
      closePaths();
      if (resetDraft) {
        clearTimeout(timer);
        desired = applied;
        clearFields();
        type.value = applied?.type ?? 'message';
        if (applied?.type === 'time') { from.value = applied.from; to.value = applied.to; }
        else text.value = applied?.value ?? '';
        renderType();
      } else if (!toggle.disabled && !same(desired, applied)) {
        // A newer intent may have been sent with the generation that just ended.
        send('setFilter', { filter: desired });
      } else if (!row.hidden && type.value === 'path' && desired?.value !== text.value && document.activeElement === text) {
        queryPaths();
      }
    }
    function queryPaths() {
      closePaths();
      if (!text.value.trim() || row.hidden || toggle.disabled) return;
      const id = requestId;
      pathTimer = setTimeout(() => {
        pathTimer = undefined;
        send('historyPaths', { id, query: text.value });
      }, 150);
    }
    function selectPath(value) {
      text.value = value;
      closePaths();
      apply();
    }
    function setActive(index) {
      active = index;
      const options = [...list.children];
      for (const [i, option] of options.entries()) option.setAttribute('aria-selected', String(i === index));
      text.setAttribute('aria-activedescendant', options[index].id);
      options[index].scrollIntoView({ block: 'nearest' });
    }
    function suggestions({ id, paths: values }) {
      if (id !== requestId || row.hidden || type.value !== 'path' || document.activeElement !== text) return;
      paths = values;
      list.replaceChildren(...paths.map((value, index) => {
        const option = document.createElement('div');
        option.id = `history-path-${index}`;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.title = option.textContent = value;
        option.addEventListener('mousedown', event => event.preventDefault());
        option.addEventListener('click', () => selectPath(value));
        return option;
      }));
      list.hidden = !paths.length;
      if (paths.length) {
        const rect = text.getBoundingClientRect();
        const below = window.innerHeight - rect.bottom - 4, above = rect.top - 4;
        const upward = below < 90 && above > below;
        list.classList.toggle('filter-paths-up', upward);
        list.style.maxHeight = `${Math.max(0, Math.min(240, upward ? above : below))}px`;
      }
      text.setAttribute('aria-expanded', String(!list.hidden));
    }

    const focusField = () => (type.value === 'time' ? preset : text).focus();
    toggle.addEventListener('click', () => {
      open = !open;
      render({ ready: !toggle.disabled, comparing: toggle.hidden, filter: applied });
      if (open) { showLog(); focusField(); }
    });
    type.addEventListener('change', () => { clearFields(); renderType(); publish(null); });
    clear.addEventListener('click', () => { clearFields(); publish(null); focusField(); });
    const changeText = () => {
      if (type.value === 'path') { invalid(); queryPaths(); }
      else apply(220);
    };
    text.addEventListener('input', event => { if (!event.isComposing) changeText(); });
    text.addEventListener('compositionstart', () => { clearTimeout(timer); closePaths(); });
    text.addEventListener('compositionend', changeText);
    text.addEventListener('focus', () => { if (type.value === 'path') queryPaths(); });
    text.addEventListener('blur', closePaths);
    text.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (!list.hidden && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
        event.preventDefault();
        const next = event.key === 'ArrowDown' ? active + 1 : active < 0 ? paths.length - 1 : active - 1;
        setActive((next + paths.length) % paths.length);
      } else if (event.key === 'Enter') {
        event.preventDefault();
        if (active >= 0) selectPath(paths[active]);
        else { closePaths(); apply(); }
      } else if (event.key === 'Escape' && !list.hidden) { event.preventDefault(); closePaths(); }
    });
    preset.addEventListener('change', () => {
      const days = Number(preset.value);
      if (!days) return;
      const today = new Date(), first = new Date(today);
      first.setDate(first.getDate() - days + 1);
      from.value = localDay(first);
      to.value = localDay(today);
      apply();
    });
    for (const input of [from, to]) input.addEventListener('change', () => { preset.value = '0'; apply(); });
    renderType();
    return { render, reset, suggestions };
  };
})();
