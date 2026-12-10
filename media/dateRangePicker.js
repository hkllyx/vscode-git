(() => {
  'use strict';

  const dayMs = 86400000;
  const dayKey = stamp => new Date(stamp).toISOString().slice(0, 10);
  const todayStamp = () => {
    const date = new Date();
    return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  };
  function shiftMonth(stamp, months = 0) {
    const date = new Date(stamp);
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + months);
    return date.getTime();
  }

  globalThis.gitBranchDateRangePicker = function ($, t, onApply) {
    const trigger = $('filter-date-range'), summary = $('filter-date-summary');
    const dialog = $('filter-date-picker'), months = $('filter-date-months');
    const previous = $('filter-date-prev'), next = $('filter-date-next');
    const draft = $('filter-date-draft'), apply = $('filter-date-apply');
    const presets = [...dialog.querySelectorAll('[data-days]')];
    const locale = document.documentElement.lang || undefined;
    const format = options => new Intl.DateTimeFormat(locale, { ...options, calendar: 'gregory', timeZone: 'UTC' });
    const monthName = format({ year: 'numeric', month: 'long' });
    const weekday = format({ weekday: 'short' });
    const dayLabel = format({ dateStyle: 'full' });
    const weekdays = Array.from({ length: 7 }, (_, index) => weekday.format((4 + index) * dayMs)); // Monday, January 5, 1970.
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
    const minMonth = Date.parse('0001-01-01'), maxMonth = Date.parse('9999-12-01');
    let value = null, first, last, visibleMonth, today, shown = 1;
    const interval = (from, to) => `${from} \u2013 ${to}`;
    const element = (tag, className, label) => {
      const node = document.createElement(tag);
      node.className = className;
      if (label !== undefined) node.textContent = label;
      return node;
    };

    function dateButton(stamp, focus) {
      const button = element('button', 'date-day', String(new Date(stamp).getUTCDate()));
      button.type = 'button';
      button.tabIndex = stamp === focus ? 0 : -1;
      button.dataset.stamp = stamp;
      button.setAttribute('aria-label', dayLabel.format(stamp));
      button.setAttribute('aria-pressed', String(stamp === first || stamp === last));
      button.classList.toggle('in-range', stamp >= first && stamp <= last);
      if (stamp === today) button.setAttribute('aria-current', 'date');
      return button;
    }
    function calendar(month, focus) {
      const node = element('section', 'date-month');
      const title = element('h3', 'date-month-name', monthName.format(month));
      const grid = element('div', 'date-grid');
      const end = shiftMonth(month, 1);
      const tabbable = [focus, first, today].find(stamp => stamp >= month && stamp < end) ?? month;
      const offset = (new Date(month).getUTCDay() + 6) % 7;
      for (const name of weekdays) grid.append(element('span', 'date-weekday', name));
      for (let index = 0; index < 42; index++) {
        const stamp = month + (index - offset) * dayMs;
        grid.append(stamp >= month && stamp < end ? dateButton(stamp, tabbable) : element('span', 'date-blank'));
      }
      node.append(title, grid);
      return node;
    }
    function render(focus) {
      const maxFirstMonth = shiftMonth(maxMonth, 1 - shown);
      visibleMonth = Math.min(visibleMonth, maxFirstMonth);
      months.replaceChildren(...Array.from({ length: shown }, (_, index) => calendar(shiftMonth(visibleMonth, index), focus)));
      previous.disabled = visibleMonth <= minMonth;
      next.disabled = visibleMonth >= maxFirstMonth;
      apply.disabled = last === undefined;
      draft.textContent = last !== undefined ? interval(dayKey(first), dayKey(last)) : first !== undefined
        ? `${dayKey(first)} · ${t('history.filterPickEnd')}` : t('history.filterPickStart');
      for (const button of presets) {
        const active = last === today && first === today - (Number(button.dataset.days) - 1) * dayMs;
        button.setAttribute('aria-pressed', String(active));
      }
      if (focus !== undefined) months.querySelector(`[data-stamp="${focus}"]`)?.focus({ preventScroll: true });
    }
    function place() {
      const count = dialog.clientWidth >= 570 ? 2 : 1;
      if (count !== shown) {
        shown = count;
        dialog.classList.toggle('two-months', count === 2);
        render();
      }
      const anchor = trigger.getBoundingClientRect();
      const { offsetWidth: width, offsetHeight: height } = dialog;
      const maxTop = Math.max(6, innerHeight - height - 6);
      const below = anchor.bottom + 4, above = anchor.top - height - 4;
      const top = below <= maxTop || above < 6 ? Math.min(below, maxTop) : above;
      dialog.style.left = `${Math.max(6, Math.min(anchor.left, innerWidth - width - 6))}px`;
      dialog.style.top = `${top}px`;
    }
    function close() {
      if (dialog.open) dialog.close();
      trigger.setAttribute('aria-expanded', 'false');
    }
    function set(filter) {
      value = filter;
      summary.textContent = value ? interval(value.from, value.to) : t('history.filterDateRange');
      trigger.title = summary.textContent;
      trigger.classList.toggle('is-empty', !value);
      close();
    }

    trigger.addEventListener('click', () => {
      today = todayStamp();
      first = value ? Date.parse(value.from) : undefined;
      last = value ? Date.parse(value.to) : undefined;
      visibleMonth = shiftMonth(first ?? today);
      render();
      dialog.showModal();
      trigger.setAttribute('aria-expanded', 'true');
      place();
      (months.querySelector('[aria-pressed="true"]') ?? months.querySelector('[aria-current="date"]') ?? months.querySelector('[tabindex="0"]'))?.focus({ preventScroll: true });
    });
    dialog.addEventListener('close', () => { if (!dialog.open) trigger.setAttribute('aria-expanded', 'false'); });
    dialog.addEventListener('click', event => {
      if (event.target !== dialog) return;
      const rect = dialog.getBoundingClientRect();
      const { clientX: x, clientY: y } = event;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) close();
    });
    window.addEventListener('resize', () => { if (dialog.open) place(); });
    previous.addEventListener('click', () => { visibleMonth = shiftMonth(visibleMonth, -1); render(); });
    next.addEventListener('click', () => { visibleMonth = shiftMonth(visibleMonth, 1); render(); });
    for (const button of presets) button.addEventListener('click', () => {
      first = today - (Number(button.dataset.days) - 1) * dayMs;
      last = today;
      visibleMonth = shiftMonth(shown === 1 ? last : first);
      render();
    });
    months.addEventListener('click', event => {
      const button = event.target.closest('[data-stamp]');
      if (!button) return;
      const picked = Number(button.dataset.stamp);
      if (first === undefined || last !== undefined) { first = picked; last = undefined; }
      else [first, last] = picked < first ? [picked, first] : [first, picked];
      render(picked);
    });
    months.addEventListener('keydown', event => {
      const offsets = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 };
      if (!event.target.matches('[data-stamp]') || !Object.hasOwn(offsets, event.key)) return;
      event.preventDefault();
      const stamp = Number(event.target.dataset.stamp) + offsets[event.key] * dayMs;
      const month = shiftMonth(stamp);
      if (month < minMonth || month > maxMonth) return;
      if (month < visibleMonth) visibleMonth = month;
      else if (month >= shiftMonth(visibleMonth, shown)) visibleMonth = shiftMonth(month, 1 - shown);
      render(stamp);
    });
    apply.addEventListener('click', () => {
      const filter = { type: 'time', from: dayKey(first), to: dayKey(last), timeZone };
      set(filter);
      onApply(filter);
    });
    set(null);
    return { set, close, hasValue: () => Boolean(value) };
  };
})();
