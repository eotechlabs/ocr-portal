'use strict';

const { Queue } = require('bullmq');
const IORedis = require('ioredis');
const config = require('../config');
const reviews = require('../services/reviewService');

const QUEUE_NAME = 'reviews';

function createConnection() {
  return new IORedis(config.queueUrl, { maxRetriesPerRequest: null });
}

// The PostgreSQL row is the durable enqueue operation. Redis can be down at
// creation time or lose its data later. A stable ID coalesces repeated deliveries.
async function reconcile(queue) {
  const ids = await reviews.dispatchableIds();
  for (let i = 0; i < ids.length; i += 100) {
    await queue.addBulk(ids.slice(i, i + 100).map((reviewJobId) => ({
      name: 'review',
      data: { reviewJobId },
      opts: { jobId: `review-${reviewJobId}`, removeOnComplete: true, removeOnFail: true }
    })));
  }
}

let dispatch;

function requestDispatch() {
  dispatch?.();
}

function startDispatcher(queueName) {
  const connection = createConnection();
  const queue = new Queue(queueName, { connection });
  queue.on('error', (err) => console.error('Queue error:', err.message));
  let busy = false;
  dispatch = async () => {
    if (busy || connection.status !== 'ready') return;
    busy = true;
    try {
      await reconcile(queue);
    } catch (err) {
      console.error('Review dispatch failed, will retry:', err.message);
    } finally {
      busy = false;
    }
  };
  connection.on('ready', dispatch);
  const timer = setInterval(dispatch, 15000);
  timer.unref();
  requestDispatch();
  return async () => {
    clearInterval(timer);
    connection.off('ready', dispatch);
    dispatch = undefined;
    await queue.close();
    connection.disconnect();
  };
}

module.exports = { QUEUE_NAME, createConnection, startDispatcher, requestDispatch, reconcile };
