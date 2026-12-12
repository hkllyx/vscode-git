'use strict';

const { t } = require('../i18n');
const { BranchError, shortOid } = require('../util/format');
const { groupRefs, refAppearance } = require('../views/refPresentation');

const favoriteKinds = ['current', 'local', 'remote', 'tag', 'tagobject'];
const favoriteActions = new Map([['favoriteRef', true], ['unfavoriteRef', false]]);
const actions = new Map(Object.entries({
  openHistory: ['head', 'current', 'local', 'remote', 'tag'],
  checkout: ['local'], checkoutRemote: ['remote'], checkoutUpdate: ['local'],
  createFrom: ['current', 'local', 'remote'],
  compareWithCurrent: ['local', 'remote'], compareWithUpstream: ['current', 'local'], compareWith: ['current', 'local', 'remote'],
  mergeIntoCurrent: ['local', 'remote'], rebaseCurrent: ['local', 'remote'], newWorktree: ['current', 'local', 'remote'],
  pull: ['current', 'local'], push: ['current', 'local'], pullMerge: ['remote'], pullRebase: ['remote'],
  copyBranchName: favoriteKinds, renameBranch: ['current', 'local'], deleteBranch: ['local', 'remote'],
  favoriteRef: favoriteKinds, unfavoriteRef: favoriteKinds
}));
const favoritesKey = repoId => `git-branch.favoriteRefs:${repoId}`;
const toolbarActions = new Set(['selectRepository', 'fetchAll', 'showTags', 'hideTags']);
const sameInputs = (a, b) => a?.every((value, i) => value === b[i]);

function refTooltip(name, tracking) {
  return [name, tracking && t('branch.upstreamLabel', { name: tracking.replace(/^refs\/(?:remotes|heads)\//, '') })].filter(Boolean).join('\n');
}

function branchRow(item, head, favorite) {
  const { current, icon } = refAppearance(item, head);
  const nonCommitTag = item.kind === 'tag' && !item.oid;
  const kind = current ? 'current' : nonCommitTag ? 'tagobject' : item.oid ? item.kind : undefined;
  const tooltip = [refTooltip(item.name, item.upstream?.tracking), item.upstreamGone && t('branch.upstreamGone')].filter(Boolean).join('\n');
  const { ahead, behind } = !item.upstreamGone && item.trackingCount || {};
  const trackingBadge = [ahead && `↑${ahead}`, behind && `↓${behind}`].filter(Boolean).join(' ');
  return {
    ref: item.ref, label: item.name, kind, icon, tooltip, favorite,
    accessibleLabel: [tooltip, current && t('branch.current'), favorite && t('branch.favorited'),
      nonCommitTag && t('branch.nonCommit')].filter(Boolean).join('\n'),
    description: item.upstreamGone ? '⚠' : nonCommitTag ? t('branch.nonCommit') : undefined,
    trackingBadge: trackingBadge || undefined
  };
}

class BranchView {
  constructor(registry, storage) {
    this.registry = registry;
    this.storage = storage;
    this.savedFavorites = new Map();
  }

  favorites(repoId) {
    if (!this.savedFavorites.has(repoId)) {
      const stored = repoId && this.storage?.get(favoritesKey(repoId));
      this.savedFavorites.set(repoId, new Set(Array.isArray(stored) ? stored : []));
    }
    return this.savedFavorites.get(repoId);
  }

  async setFavorite({ repoId, ref }, favorite) {
    const packet = this.packet();
    const row = this.rows.get(ref);
    if (!repoId || packet.repoId !== repoId || !favoriteKinds.includes(row?.kind) || row.favorite === favorite) return false;
    const previous = this.favorites(repoId);
    const next = new Set(previous);
    if (favorite) next.add(ref); else next.delete(ref);
    this.savedFavorites.set(repoId, next);
    try { await this.storage?.update(favoritesKey(repoId), next.size ? [...next] : undefined); }
    catch (error) {
      if (this.favorites(repoId) === next) this.savedFavorites.set(repoId, previous);
      throw error;
    }
    return true;
  }

  packet() {
    const { active: repo, showTags, repositories, noRepositoryMessage } = this.registry;
    const snapshot = repo?.snapshot;
    const favorites = this.favorites(repo?.id);
    const key = [repo, snapshot, repo?.error, showTags, repositories?.size, repo ? undefined : noRepositoryMessage, favorites];
    if (sameInputs(this.key, key)) return this.current;
    this.key = key;
    const revision = (this.current?.revision ?? 0) + 1;
    const rows = this.rows = new Map();
    const packet = this.current = { revision, showTags, hasChoices: repositories?.size > 1, repoId: repo?.id, repository: repo?.name, sections: [] };
    if (!repo || !snapshot || repo.error) {
      packet.message = !repo ? noRepositoryMessage : repo.error ? t('repo.readError', { detail: repo.error }) : t('repo.reading');
      return packet;
    }
    const { head } = snapshot;
    const headLabel = t(head.ref ? 'branch.headCurrent' : 'branch.headDetached');
    packet.head = {
      ref: 'HEAD', kind: head.oid ? 'head' : undefined, label: headLabel,
      description: !head.oid ? t('branch.noCommits') : !head.ref ? shortOid(head.oid) : undefined,
      tooltip: refTooltip(head.ref?.slice('refs/heads/'.length) || headLabel, snapshot.byRef?.get(head.ref)?.upstream?.tracking)
    };
    packet.sections = groupRefs(snapshot, { tags: showTags, favorites }).map(({ kind, label, refs }) => ({
      kind, label, rows: refs.map(item => branchRow(item, head, favorites.has(item.ref)))
    }));
    for (const row of [packet.head, ...packet.sections.flatMap(section => section.rows)]) rows.set(row.ref, row);
    return packet;
  }

  resolve(action, context) {
    const packet = this.packet();
    const row = this.rows.get(context.gbRef);
    if (packet.revision !== context.gbBranchRevision || packet.repoId !== context.gbRepo || !actions.get(action)?.includes(row?.kind) ||
      (favoriteActions.has(action) && favoriteActions.get(action) === row.favorite)) {
      throw new BranchError(t('history.staleAction'));
    }
    return { repoId: packet.repoId, ref: row.ref };
  }
}

module.exports = { BranchView, actions, favoriteActions, toolbarActions };
