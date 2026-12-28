'use strict';

const { execFile } = require('child_process');
const { promisify } = require('util');
const { withOcrEnv } = require('./ocrEnv');

const execFileAsync = promisify(execFile);

const portalVersion = require('../../package.json').version;

let ocrVersionPromise = null;

async function readOcrVersion() {
  try {
    const { stdout } = await withOcrEnv(null, (env) =>
      execFileAsync('ocr', ['--version'], { timeout: 5000, env })
    );
    const firstLine = stdout.trim().split('\n')[0] || '';
    const match = firstLine.match(/v[\d.]+/);
    return match ? match[0] : firstLine || null;
  } catch {
    return null;
  }
}

function getOcrVersion() {
  if (!ocrVersionPromise) ocrVersionPromise = readOcrVersion();
  return ocrVersionPromise;
}

async function getVersions() {
  return {
    portal: portalVersion,
    ocr: await getOcrVersion()
  };
}

module.exports = { getVersions };
