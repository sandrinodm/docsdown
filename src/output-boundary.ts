import { Data, Effect, FileSystem, Semaphore } from 'effect';
import * as path from 'node:path';

import { causeMessage } from './errors.ts';

/**
 * Filesystem content accepted by the archive's atomic writer.
 */
export type OutputFileContent = string | Uint8Array;

/**
 * Security failure raised when an archive path is unsafe or cannot be verified.
 */
export class OutputBoundaryError extends Data.TaggedError('OutputBoundaryError')<{
  /**
   * Boundary operation that failed.
   */
  readonly operation: string;

  /**
   * Untrusted or derived path being checked.
   */
  readonly filePath: string;

  /**
   * Human-readable failure reason.
   */
  readonly message: string;
}> {}

/**
 * Canonical output-root policy used by every archive filesystem mutation.
 */
export interface OutputBoundary {
  /**
   * Absolute output directory supplied by the caller.
   */
  readonly rootDirectory: string;

  /**
   * Validates a file destination lexically and against every existing filesystem ancestor.
   */
  readonly resolveFile: (candidate: string) => Effect.Effect<string, OutputBoundaryError>;

  /**
   * Checks whether a verified regular path currently exists.
   */
  readonly exists: (candidate: string) => Effect.Effect<boolean, OutputBoundaryError>;

  /**
   * Reads a verified file without following a path outside the output root.
   */
  readonly readFile: (candidate: string) => Effect.Effect<Uint8Array, OutputBoundaryError>;

  /**
   * Reads a verified UTF-8 file without following a path outside the output root.
   */
  readonly readFileString: (candidate: string) => Effect.Effect<string, OutputBoundaryError>;

  /**
   * Atomically writes a verified file without following a final symlink or hard link.
   */
  readonly writeFile: (
    candidate: string,
    content: OutputFileContent,
  ) => Effect.Effect<void, OutputBoundaryError>;

  /**
   * Removes a verified file without resolving through an escaping parent symlink.
   */
  readonly removeFile: (candidate: string) => Effect.Effect<void, OutputBoundaryError>;
}

/**
 * Creates an output-boundary error mapper for one filesystem operation.
 */
const boundaryError = (operation: string, filePath: string) => (cause: unknown) =>
  new OutputBoundaryError({ operation, filePath, message: causeMessage(cause) });

/**
 * Returns whether a resolved path is strictly below a canonical directory.
 */
const isBelow = (rootDirectory: string, candidate: string): boolean => {
  const relative = path.relative(rootDirectory, candidate);
  return (
    Boolean(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
};

/**
 * Runs one filesystem operation, reporting any platform failure as a boundary error for that
 * operation and path.
 */
const attempt = <A, E, R>(operation: string, filePath: string, effect: Effect.Effect<A, E, R>) =>
  Effect.mapError(effect, boundaryError(operation, filePath));

/**
 * Describes a path that would leave, or be redirected within, the output root.
 */
const violation = (operation: string, filePath: string, message: string) =>
  new OutputBoundaryError({ operation, filePath, message });

/**
 * The canonical root and shared state every boundary operation checks against.
 */
type BoundaryContext = {
  /**
   * Filesystem service every operation goes through.
   */
  readonly fileSystem: FileSystem.FileSystem;

  /**
   * Absolute output directory supplied by the caller.
   */
  readonly rootDirectory: string;

  /**
   * The output directory after resolving symlinks: the trust anchor for every later path.
   */
  readonly canonicalRoot: string;

  /**
   * Serializes directory creation across concurrent writes.
   */
  readonly directorySemaphore: Semaphore.Semaphore;
};

/**
 * Establishes a canonical, fail-closed filesystem boundary for one output directory.
 *
 * Existing ancestors are resolved before use, newly required directories are created one segment at
 * a time, and file replacement uses a temporary file plus rename so final symlinks and hard links
 * are never followed for writes.
 */
export const makeOutputBoundary = Effect.fn('makeOutputBoundary')(function* (
  outputDirectory: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const rootDirectory = path.resolve(outputDirectory);
  const canonicalRoot = yield* resolveCanonicalRoot(fileSystem, rootDirectory);
  const directorySemaphore = yield* Semaphore.make(1);
  const context: BoundaryContext = { fileSystem, rootDirectory, canonicalRoot, directorySemaphore };
  return {
    rootDirectory,
    resolveFile: resolveFileWith(context),
    exists: existsWith(context),
    readFile: readFileWith(context),
    readFileString: readFileStringWith(context),
    writeFile: writeFileWith(context),
    removeFile: removeFileWith(context),
  } satisfies OutputBoundary;
});

/**
 * Creates the output root and resolves it to its canonical directory, the trust anchor every later
 * path must resolve beneath.
 */
const resolveCanonicalRoot = (fileSystem: FileSystem.FileSystem, rootDirectory: string) =>
  Effect.gen(function* () {
    yield* attempt(
      'create output root',
      rootDirectory,
      fileSystem.makeDirectory(rootDirectory, { recursive: true }),
    );
    const canonicalRoot = path.resolve(
      yield* attempt('resolve output root', rootDirectory, fileSystem.realPath(rootDirectory)),
    );
    const rootInfo = yield* attempt(
      'inspect output root',
      rootDirectory,
      fileSystem.stat(canonicalRoot),
    );
    if (rootInfo.type !== 'Directory') {
      return yield* violation(
        'inspect output root',
        rootDirectory,
        'Output root must resolve to a directory',
      );
    }

    return canonicalRoot;
  });

/**
 * Resolves one candidate into matching lexical and canonical locations below the root, without
 * filesystem access.
 */
const describeCandidate = (context: BoundaryContext, candidate: string) =>
  Effect.try({
    /**
     * Rejects paths outside the root, then splits the rest into the parent directories to verify.
     */
    try: () => {
      const destination = path.resolve(candidate);
      if (!isBelow(context.rootDirectory, destination)) {
        throw new Error(`Destination must be a file beneath the output root: ${candidate}`);
      }

      const relative = path.relative(context.rootDirectory, destination);
      return {
        destination,
        canonicalDestination: path.resolve(context.canonicalRoot, ...relative.split(path.sep)),
        directorySegments: path
          .dirname(relative)
          .split(path.sep)
          .filter((segment) => segment !== '.'),
      };
    },
    catch: boundaryError('validate destination', candidate),
  });

/**
 * Walks the parent directories one segment at a time, optionally creating missing ones.
 *
 * Each existing segment must resolve to exactly where it should be, so a symlinked or redirected
 * parent is rejected before anything is read or written through it. Stops at the first missing
 * segment when `create` is false.
 */
const inspectDirectories = (
  context: BoundaryContext,
  segments: ReadonlyArray<string>,
  create: boolean,
) =>
  Effect.gen(function* () {
    let lexicalDirectory = context.rootDirectory;
    let canonicalDirectory = context.canonicalRoot;
    for (const segment of segments) {
      lexicalDirectory = path.join(lexicalDirectory, segment);
      canonicalDirectory = path.join(canonicalDirectory, segment);
      const present = yield* inspectDirectory(context, {
        lexicalDirectory,
        canonicalDirectory,
        create,
      });
      if (!present) {
        return;
      }
    }
  });

/**
 * One parent directory to check, at its lexical and expected canonical location.
 */
type DirectoryCheck = {
  /**
   * The directory below the output root as the caller named it.
   */
  readonly lexicalDirectory: string;

  /**
   * Where the directory must resolve below the canonical root.
   */
  readonly canonicalDirectory: string;

  /**
   * Whether a missing directory is created instead of ending the walk.
   */
  readonly create: boolean;
};

/**
 * Checks, and when asked creates, one parent directory. Succeeds with `false` when the directory is
 * missing and `create` is false, and fails when it resolves elsewhere or is not a directory.
 */
const inspectDirectory = (context: BoundaryContext, check: DirectoryCheck) =>
  Effect.gen(function* () {
    const { fileSystem } = context;
    const { lexicalDirectory, canonicalDirectory, create } = check;
    const exists = yield* attempt(
      'inspect output directory',
      lexicalDirectory,
      fileSystem.exists(lexicalDirectory),
    );
    if (!exists && !create) {
      return false;
    }

    if (!exists) {
      yield* attempt(
        'create output directory',
        lexicalDirectory,
        fileSystem.makeDirectory(lexicalDirectory),
      );
    }

    const resolved = path.resolve(
      yield* attempt(
        'resolve output directory',
        lexicalDirectory,
        fileSystem.realPath(lexicalDirectory),
      ),
    );
    if (resolved !== path.resolve(canonicalDirectory)) {
      return yield* violation(
        'resolve output directory',
        lexicalDirectory,
        'Resolved directory escaped or redirected within the output root',
      );
    }

    const info = yield* attempt(
      'inspect output directory',
      lexicalDirectory,
      fileSystem.stat(resolved),
    );
    if (info.type !== 'Directory') {
      return yield* violation(
        'inspect output directory',
        lexicalDirectory,
        'Output path ancestor must be a directory',
      );
    }

    return true;
  });

/**
 * Serializes directory creation so concurrent resources cannot race on a shared missing parent.
 */
const verifyDirectories = (
  context: BoundaryContext,
  segments: ReadonlyArray<string>,
  create: boolean,
) =>
  create
    ? context.directorySemaphore.withPermit(inspectDirectories(context, segments, true))
    : inspectDirectories(context, segments, false);

/**
 * Rejects an existing final path when canonical resolution changes its destination.
 */
const verifyFinalPath = (
  context: BoundaryContext,
  destination: string,
  canonicalDestination: string,
) =>
  Effect.gen(function* () {
    const exists = yield* attempt(
      'inspect output file',
      destination,
      context.fileSystem.exists(destination),
    );
    if (exists) {
      yield* verifyExistingFinalPath(context.fileSystem, destination, canonicalDestination);
    }
  });

/**
 * Fails when an existing final path resolves somewhere other than its canonical destination.
 */
const verifyExistingFinalPath = (
  fileSystem: FileSystem.FileSystem,
  destination: string,
  canonicalDestination: string,
) =>
  attempt('resolve output file', destination, fileSystem.realPath(destination)).pipe(
    Effect.map((resolved) => path.resolve(resolved)),
    Effect.filterOrFail(
      (resolved) => resolved === canonicalDestination,
      () =>
        violation(
          'resolve output file',
          destination,
          'Resolved file escaped or redirected within the output root',
        ),
    ),
    Effect.asVoid,
  );

/**
 * Converts one verified lexical destination into its canonical root-relative location.
 */
const canonicalFile = (context: BoundaryContext, destination: string): string =>
  path.resolve(
    context.canonicalRoot,
    ...path.relative(context.rootDirectory, destination).split(path.sep),
  );

/**
 * Validates one destination without creating its missing parent directories.
 */
const resolveFileWith =
  (context: BoundaryContext): OutputBoundary['resolveFile'] =>
  (candidate) =>
    Effect.gen(function* () {
      const described = yield* describeCandidate(context, candidate);
      yield* verifyDirectories(context, described.directorySegments, false);
      yield* verifyFinalPath(context, described.destination, described.canonicalDestination);
      return described.destination;
    });

/**
 * Checks one destination only after canonical validation.
 */
const existsWith =
  (context: BoundaryContext): OutputBoundary['exists'] =>
  (candidate) =>
    Effect.gen(function* () {
      const destination = yield* resolveFileWith(context)(candidate);
      return yield* attempt(
        'inspect output file',
        destination,
        context.fileSystem.exists(canonicalFile(context, destination)),
      );
    });

/**
 * Reads binary content from the canonical root-relative destination.
 */
const readFileWith =
  (context: BoundaryContext): OutputBoundary['readFile'] =>
  (candidate) =>
    Effect.gen(function* () {
      const destination = yield* resolveFileWith(context)(candidate);
      return yield* attempt(
        'read output file',
        destination,
        context.fileSystem.readFile(canonicalFile(context, destination)),
      );
    });

/**
 * Reads text content from the canonical root-relative destination.
 */
const readFileStringWith =
  (context: BoundaryContext): OutputBoundary['readFileString'] =>
  (candidate) =>
    Effect.gen(function* () {
      const destination = yield* resolveFileWith(context)(candidate);
      return yield* attempt(
        'read output file',
        destination,
        context.fileSystem.readFileString(canonicalFile(context, destination)),
      );
    });

/**
 * Creates parents safely and atomically replaces one destination.
 *
 * Content goes to a temporary file in the same directory first and is then renamed over the
 * destination, so readers never see a partial file and an existing symlink or hard link at the
 * destination is replaced rather than followed.
 */
const writeFileWith =
  (context: BoundaryContext): OutputBoundary['writeFile'] =>
  (candidate, content) =>
    Effect.gen(function* () {
      const { destination, canonicalDestination, directorySegments } = yield* describeCandidate(
        context,
        candidate,
      );
      yield* verifyDirectories(context, directorySegments, true);
      yield* verifyFinalPath(context, destination, canonicalDestination);
      yield* Effect.scoped(
        replaceFile(context.fileSystem, destination, canonicalDestination, content),
      );
    });

/**
 * Writes `content` to a temporary file beside the canonical destination, then renames it over the
 * destination. Must run in a scope, which removes the temporary file if the rename never happens.
 */
const replaceFile = (
  fileSystem: FileSystem.FileSystem,
  destination: string,
  canonicalDestination: string,
  content: OutputFileContent,
) =>
  Effect.gen(function* () {
    const temporaryFile = yield* attempt(
      'create temporary output file',
      destination,
      fileSystem.makeTempFileScoped({
        directory: path.dirname(canonicalDestination),
        prefix: '.docsdown-',
        suffix: '.tmp',
      }),
    );
    const write =
      typeof content === 'string'
        ? fileSystem.writeFileString(temporaryFile, content)
        : fileSystem.writeFile(temporaryFile, content);
    yield* attempt('write temporary output file', destination, write);

    yield* attempt(
      'replace output file',
      destination,
      fileSystem.rename(temporaryFile, canonicalDestination),
    );
  });

/**
 * Removes one canonical root-relative destination after revalidation.
 */
const removeFileWith =
  (context: BoundaryContext): OutputBoundary['removeFile'] =>
  (candidate) =>
    Effect.gen(function* () {
      const destination = yield* resolveFileWith(context)(candidate);
      yield* attempt(
        'remove output file',
        destination,
        context.fileSystem.remove(canonicalFile(context, destination), { force: true }),
      );
    });
