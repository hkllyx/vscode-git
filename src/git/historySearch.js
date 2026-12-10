'use strict';

const { StringDecoder } = require('node:string_decoder');
const { t } = require('../i18n');
const { parseLogRow } = require('./parse');

const FILTER_TYPES = ['message', 'author', 'time', 'path', 'sha'];

function validDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const instant = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(+instant) && instant.toISOString().slice(0, 10) === value;
}

function normalizeHistoryFilter(filter) {
  const { type, value, from, to, timeZone } = filter || {};
  if (type === 'time') {
    if (!validDay(from) || !validDay(to) || from > to) return null;
    return { type, from, to, timeZone: typeof timeZone === 'string' ? timeZone.slice(0, 128) : '' };
  }
  if (typeof value !== 'string' || !value.length || !FILTER_TYPES.includes(type)) return null;
  if (type === 'path') {
    if (value.length > 4096 || value.startsWith('/') || /^[a-z]:[\\/]/i.test(value) || value.includes('\0') ||
        value.split('/').some(part => part === '.' || part === '..')) return null;
    return value.trim() ? { type, value } : null;
  }
  const text = value.trim().slice(0, 512);
  if (!text || (type === 'sha' && !/^[\da-f]{1,64}$/i.test(text))) return null;
  return { type, value: type === 'sha' ? text.toLowerCase() : text };
}

function historyMatcher({ type, value, from, to, timeZone }) {
  if (type === 'path') return () => true; // Git applies a literal, repository-root pathspec.
  const text = value?.toLowerCase();
  if (type === 'message') return (row, body = '') => row.subject.toLowerCase().includes(text) || body.toLowerCase().includes(text);
  if (type === 'author') return row => row.author?.toLowerCase().includes(text);
  if (type === 'sha') return row => row.oid.startsWith(text);
  const dateOptions = { year: 'numeric', month: '2-digit', day: '2-digit' };
  let calendar;
  try { calendar = new Intl.DateTimeFormat('en-US', { ...dateOptions, timeZone: timeZone || undefined }); }
  catch { calendar = new Intl.DateTimeFormat('en-US', dateOptions); }
  return row => {
    if (!row.date) return false;
    const time = Date.parse(row.date);
    if (!Number.isFinite(time)) return false;
    const parts = Object.fromEntries(calendar.formatToParts(time).map(({ type: key, value: part }) => [key, part]));
    const day = `${parts.year.padStart(4, '0')}-${parts.month}-${parts.day}`;
    return day >= from && day <= to;
  };
}

// Git terminates both fields and records with NUL. Decode incrementally so a
// split UTF-8 code point, split record or unreturned lookahead never moves the cursor.
async function searchHistory(client, args, { signal, input, side, filter, limit, start }) {
  const matches = historyMatcher(filter);
  const fieldCount = filter.type === 'message' ? 6 : 5;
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
  const paths = filter.type === 'path' ? [filter.value] : [];
  await client.scan([...args, `--skip=${start}`, '--', ...paths], { signal, input }, consume);
  if (!hasMore && (decoder.end() || carry || fields.length)) throw new Error(t('git.invalidLog'));
  return { commits, hasMore, scanned };
}

module.exports = { normalizeHistoryFilter, searchHistory };
