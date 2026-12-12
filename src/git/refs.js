'use strict';

const HEADS = 'refs/heads/';
const REMOTES = 'refs/remotes/';

// A branch switch can keep the same commit, so compare both parts of HEAD.
const sameHead = (actual, expected) => actual.ref === expected?.ref && actual.oid === expected?.oid;

module.exports = { HEADS, REMOTES, sameHead };
