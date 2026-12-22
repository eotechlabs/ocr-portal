'use strict';

/** Error caused by client input, reported as HTTP 400. */
function badRequest(message) {
  return Object.assign(new Error(message), { status: 400 });
}

/** Ids are interpolated into API paths, so anything unexpected is rejected. */
function assertPrNumber(number) {
  if (!/^\d+$/.test(String(number))) throw badRequest('Invalid PR/MR number');
}

module.exports = { badRequest, assertPrNumber };
