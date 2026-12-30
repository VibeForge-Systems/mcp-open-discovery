import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

import type { PluginManifestV2 } from '../types';

/**
 * validatePluginRoot (plugin-loader.ts) on a thread of its own. It reads, hashes and scans a whole
 * dist/, up to PLUGIN_MAX_ARCHIVE_TOTAL_BYTES of it, and on the main thread nobody else is served for as
 * long as that takes.
 *
 * This module is both sides: the function the loader calls, and what the thread it starts runs.
 */

interface VerifierInput {
  bundleVerifier: true;
  rootDir: string;
  manifest: PluginManifestV2;
}

type VerifierAnswer = { files: ReadonlySet<string> | undefined } | { error: { message: string; code?: unknown } };

export function validatePluginRootOffThread(
  rootDir: string,
  manifest: PluginManifestV2,
): Promise<ReadonlySet<string> | undefined> {
  return new Promise((resolve, reject) => {
    const input: VerifierInput = { bundleVerifier: true, rootDir, manifest };
    const worker = new Worker(__filename, { workerData: input });
    worker.once('message', (answer: VerifierAnswer) => {
      if ('error' in answer) {
        const { message, code } = answer.error;
        reject(Object.assign(new Error(message), code === undefined ? {} : { code }));
      } else {
        resolve(answer.files);
      }
    });
    worker.once('error', reject);
    // After a message this changes nothing. Without one, the thread ended before it had an answer.
    worker.once('exit', (exitCode) => {
      reject(new Error(`The check of plugin ${manifest.name} ended without an answer (exit code ${exitCode})`));
    });
  });
}

const input = workerData as Partial<VerifierInput> | null;
if (!isMainThread && parentPort && input?.bundleVerifier && input.rootDir !== undefined && input.manifest) {
  let answer: VerifierAnswer;
  try {
    // Required here: the loader imports this module, and only the thread needs the loader.
    const { validatePluginRoot } = require('./plugin-loader') as typeof import('./plugin-loader');
    answer = { files: validatePluginRoot(input.rootDir, input.manifest) };
  } catch (error) {
    answer = {
      error: {
        message: error instanceof Error ? error.message : String(error),
        code: error instanceof Object ? (error as { code?: unknown }).code : undefined,
      },
    };
  }
  parentPort.postMessage(answer);
}
