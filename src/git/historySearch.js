'use strict';

const { StringDecoder } = require('node:string_decoder');
const { t } = require('../i18n');
const { parseLogRow } = require('./parse');

function normalizeHistoryFilter(value) {
  const field = key => typeof value?.[key] === 'string' ? value[key].trim().slice(0, 512) : '';
  const message = field('message'), author = field('author'), date = field('date');
  return message || author || date ? { message, author, date, timeZone: date ? field('timeZone') : '' } : null;
}

function historyMatcher({ message, author, date, timeZone }) {
  const text = message.toLowerCase(), name = author.toLowerCase(), prefix = date.replace(/-/g, '/');
  if (prefix && !/^\d{4}(?:\/\d{2}(?:\/\d{2})?)?$/.test(prefix)) return undefined;
  const dateOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let calendar;
  if (prefix) {
    try { calendar = new Intl.DateTimeFormat('en-US', { ...dateOptions, timeZone: timeZone || undefined }); }
    catch { calendar = new Intl.DateTimeFormat('en-US', dateOptions); }
  }
  return (row, body = '') => {
    if (text && !row.subject.toLowerCase().includes(text) && !body.toLowerCase().includes(text)) return false;
    if (name && !row.author?.toLowerCase().includes(name)) return false;
    if (!calendar) return true;
    if (!row.date) return false;
    const time = Date.parse(row.date);
    if (!Number.isFinite(time)) return false;
    const parts = Object.fromEntries(calendar.formatToParts(time).map(({ type, value }) => [type, value]));
    return `${parts.year.padStart(4, '0')}/${parts.month}/${parts.day}`.startsWith(prefix);
  };
}

// Git terminates both fields and records with NUL. Decode incrementally so a
// split UTF-8 code point, split record or unreturned lookahead never moves the cursor.
async function searchHistory(client, args, { signal, input, side, filter, limit, start }) {
  const matches = historyMatcher(filter);
  if (!matches) return { commits: [], scanned: start, hasMore: false };
  const fieldCount = filter.message ? 6 : 5;
  const decoder = new StringDecoder('utf8');
  const commits = [], fields = [];
  let carry = '', scanned = start, hasMore = false;
  const consume = chunk => {
    const parts = decoder.write(chunk).split('\0');
    const tail = parts.pop();
    for (const part of parts) {
      if (carry.length + part.length > 24 * 1024 * 1024) throw new Error(t('git.invalidLog'));
      fields.push(carry + part);
      carry = '';
      if (fields.length !== fieldCount) continue;
      const { body, ...row } = parseLogRow(fields, side);
      fields.length = 0;
      if (matches(row, body)) {
        if (commits.length === limit) return (hasMore = true);
        commits.push(row);
      }
      scanned++;
    }
    carry += tail;
    if (carry.length > 24 * 1024 * 1024) throw new Error(t('git.invalidLog'));
    return false;
  };
  await client.scan([...args, `--skip=${start}`, '--'], { signal, input }, consume);
  if (!hasMore && (decoder.end() || carry || fields.length)) throw new Error(t('git.invalidLog'));
  return { commits, hasMore, scanned };
}

module.exports = { normalizeHistoryFilter, searchHistory };
