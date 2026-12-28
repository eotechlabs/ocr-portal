'use strict';

/** Error caused by client input, reported as HTTP 400. */
function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** Ids are interpolated into API paths, so anything unexpected is rejected. */
function assertPrNumber(number) {
  if (!/^\d+$/.test(String(number))) throw badRequest('Invalid PR/MR number');
}

function encodeBranch(branch) {
  if (typeof branch !== 'string' || !branch || branch === '.' || branch === '..') {
    throw badRequest('Invalid branch name');
  }
  return encodeURIComponent(branch);
}

function isCommitSha(value) {
  return typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value);
}

module.exports = { badRequest, assertPrNumber, encodeBranch, isCommitSha };
