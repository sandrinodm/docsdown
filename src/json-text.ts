import { Effect, Schema, SchemaGetter, SchemaIssue } from 'effect';

import { causeMessage } from './errors.ts';

/**
 * Indentation of the JSON files docsdown writes, which users may read and edit by hand.
 */
const JSON_INDENT = 2;

/**
 * Parses JSON text and fails with the parser's own message, which names the position of the syntax
 * error. `SchemaGetter.parseJson` replaces that message with "Expected a valid JSON string", which
 * leaves a user nothing to go on when fixing a hand-edited `docsdown.json`.
 */
const parseJsonWithPosition = SchemaGetter.transformEffect<unknown, string>((input, options) =>
  Effect.try({
    try: (): unknown => JSON.parse(input),
    catch: (cause) =>
      new SchemaIssue.InvalidValue({ message: causeMessage(cause) }, input, options),
  }),
);

/**
 * JSON text holding any value. Decoding only checks the syntax and fails with the parser's message;
 * encoding writes the indented form without checking the value's shape.
 */
export const IndentedJsonText = Schema.String.pipe(
  Schema.decodeTo(Schema.Unknown, {
    decode: parseJsonWithPosition,
    encode: SchemaGetter.stringifyJson({ space: JSON_INDENT }),
  }),
);

/**
 * Serializes plain data built by docsdown as indented JSON followed by a newline, the format of
 * `docsdown.json` and `manifest.json`.
 *
 * The values are records, arrays, strings, numbers and booleans that docsdown assembled itself, so
 * a value JSON cannot represent is a bug and dies as a defect instead of joining the error
 * channel.
 */
export const encodeIndentedJsonFile = (value: unknown): Effect.Effect<string> =>
  Schema.encodeEffect(IndentedJsonText)(value).pipe(
    Effect.map((json) => `${json}\n`),
    Effect.orDie,
  );
