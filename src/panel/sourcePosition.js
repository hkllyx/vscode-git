'use strict';

const MAX_TEXT = 1024 * 1024;
const MAX_EDITS = 128;
const MAX_SCAN = 500_000;

function mapSourceLine(original, source, line) {
  if (original === source || original.length > MAX_TEXT || source.length > MAX_TEXT) return line;
  const before = original.split(/\r\n|\r|\n/), after = source.split(/\r\n|\r|\n/);
  let start = 0, end = before.length, targetEnd = after.length;
  while (start < end && start < targetEnd && before[start] === after[start]) start++;
  if (line < start) return line;
  while (end > start && targetEnd > start && before[end - 1] === after[targetEnd - 1]) { end--; targetEnd--; }
  if (line >= end) return line + targetEnd - end;

  // Bounded Myers alignment, carrying only the requested line along each frontier path.
  // A removed line maps to the next position on that path instead of pointing past the hunk.
  const fallback = Math.min(line, targetEnd);
  let previous = new Map([[1, { x: start }]]), scanned = 0;
  for (let edits = 0; edits <= MAX_EDITS; edits++) {
    const next = new Map();
    for (let k = -edits; k <= edits; k += 2) {
      const down = previous.get(k + 1), right = previous.get(k - 1);
      const canInsert = down && down.x - k <= targetEnd;
      const canDelete = right && right.x < end;
      const insert = canInsert && (!canDelete || down.x > right.x);
      if (!insert && !canDelete) continue;
      const step = insert ? down : right;
      let x = step.x + Number(!insert), y = x - k, mapped = step.mapped;
      if (!insert && step.x === line) mapped = y;
      while (x < end && y < targetEnd && before[x] === after[y]) {
        if (++scanned > MAX_SCAN) return fallback;
        if (x === line) mapped = y;
        x++; y++;
      }
      if (x === end && y === targetEnd) return mapped ?? fallback;
      next.set(k, { x, mapped });
    }
    if (!next.size) break;
    previous = next;
  }
  return fallback;
}

module.exports = { mapSourceLine };
