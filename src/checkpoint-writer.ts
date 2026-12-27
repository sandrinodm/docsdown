import { Effect, Semaphore } from 'effect';
import * as path from 'node:path';

import type { CheckpointDocument } from './archive-progress.ts';
import type { OutputBoundary, OutputBoundaryError } from './output-boundary.ts';

import { encodeIndentedJsonFile } from './json-text.ts';
import { RESUME_CHECKPOINT_FILENAME } from './manifest.ts';

/**
 * Time between two checkpoints of a running download. A crash repeats at most this much work.
 */
const CHECKPOINT_INTERVAL = '2 seconds';

/**
 * Keeps the progress of one run on disk.
 */
export type CheckpointWriter = {
  /**
   * Saves the current progress unless it is already on disk.
   */
  readonly save: Effect.Effect<void, OutputBoundaryError>;

  /**
   * Saves the progress before `work` starts and regularly while it runs.
   */
  readonly saveWhile: <A, E, R>(
    work: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | OutputBoundaryError, R>;

  /**
   * Removes the checkpoint of a finished run.
   */
  readonly remove: Effect.Effect<void, OutputBoundaryError>;
};

/**
 * Creates the writer for the archive behind `outputBoundary`; `describe` returns the document to
 * save.
 */
export const makeCheckpointWriter = (
  outputBoundary: OutputBoundary,
  describe: () => CheckpointDocument,
): CheckpointWriter => {
  const destination = path.join(outputBoundary.rootDirectory, RESUME_CHECKPOINT_FILENAME);
  const semaphore = Semaphore.makeUnsafe(1);
  let saved: string | undefined;

  const save = semaphore
    .withPermit(
      Effect.gen(function* () {
        const json = yield* Effect.suspend(() => encodeIndentedJsonFile(describe()));
        if (json === saved) {
          return;
        }

        yield* outputBoundary.writeFile(destination, json);
        saved = json;
      }),
    )
    .pipe(Effect.uninterruptible);
  // A failed intermediate save is repeated by the next one, and the last one reports its failure.
  const saveRegularly = save.pipe(Effect.ignore, Effect.delay(CHECKPOINT_INTERVAL), Effect.forever);

  return {
    save,
    saveWhile: (work) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* save;
          yield* Effect.forkScoped(saveRegularly);
          return yield* work;
        }),
      ),
    remove: outputBoundary.removeFile(destination),
  };
};
