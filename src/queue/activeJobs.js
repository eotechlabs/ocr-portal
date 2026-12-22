'use strict';

// Review job id -> AbortController for jobs held by the worker in this process
const controllers = new Map();

function register(jobId) {
  const controller = new AbortController();
  controllers.set(jobId, controller);
  return controller.signal;
}

function unregister(jobId) {
  controllers.delete(jobId);
}

/** Returns false when the worker is not processing this job. */
function abort(jobId) {
  const controller = controllers.get(jobId);
  if (!controller) return false;
  controller.abort();
  return true;
}

module.exports = { register, unregister, abort };
