'use strict';

const { t } = require('../i18n');
const { compareName } = require('../util/format');

function groupRefs({ allRefs }, { remotes = true, tags = false, favorites, include = () => true } = {}) {
  const groups = [{ kind: 'local', label: t('branch.local'), refs: [] }];
  if (remotes) groups.push({ kind: 'remote', label: t('branch.remote'), refs: [] });
  if (tags) groups.push({ kind: 'tag', label: t('branch.tags'), refs: [] });
  const byKind = new Map(groups.map(group => [group.kind, group.refs]));
  const starred = [];
  for (const item of allRefs) {
    const group = byKind.get(item.kind);
    if (group && include(item)) (favorites?.has(item.ref) ? starred : group).push(item);
  }
  if (starred.length) groups.unshift({ kind: 'favorites', label: t('branch.favorites'), refs: starred });
  for (const { refs } of groups) refs.sort((a, b) => compareName(a.name, b.name) || compareName(a.ref, b.ref));
  return groups;
}

function refAppearance(item, head) {
  const current = item.ref === head.ref;
  return { current, icon: current ? 'pass' : item.kind === 'tag' ? 'tag' : 'git-branch' };
}

module.exports = { groupRefs, refAppearance };
