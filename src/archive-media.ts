import { Effect, Stream } from 'effect';
import * as HttpClient from 'effect/http/HttpClient';

import { DownloadError } from './errors.ts';

/**
 * One remote media resource to fetch beneath the archive root.
 */
export interface ArchiveMedia {
  /**
   * Provider discovery order used to resolve destination collisions deterministically.
   */
  readonly order?: number;

  /**
   * Provider-supplied resource key used instead of the destination for duplicate suppression.
   */
  readonly dedupeKey?: string;

  /**
   * Remote media URL.
   */
  readonly url: string;

  /**
   * Transport URL when the provider reads the resource through a different origin.
   *
   * The canonical `url` remains the only value persisted in manifests and failures.
   */
  readonly requestUrl?: string;

  /**
   * Transport URL appended to HTTP status failures when required by provider diagnostics.
   */
  readonly httpErrorUrl?: string;

  /**
   * Absolute path selected beneath the archive root.
   */
  readonly destination: string;

  /**
   * Caller-supplied request headers, including provider authorization when required.
   */
  readonly headers?: Readonly<Record<string, string>>;

  /**
   * Provider-known size that can reject a request before transfer.
   */
  readonly knownBytes?: number;
}

/**
 * Describes a media resource rejected by the per-file size limit.
 */
const mediaTooLarge = (url: string, maxBytes: number): DownloadError =>
  new DownloadError({ url, message: `Media exceeds ${maxBytes} byte limit` });

/**
 * Collects a response body while enforcing a byte ceiling as chunks arrive.
 *
 * Stopping at the first chunk that crosses the limit bounds memory use even when a server omits or
 * misreports `content-length`, and interrupting the stream releases the underlying connection.
 */
const readBoundedBody = <E>(url: string, body: Stream.Stream<Uint8Array, E>, maxBytes: number) =>
  Effect.gen(function* () {
    const chunks: Array<Uint8Array> = [];
    let received = 0;
    yield* Stream.runForEach(body, (chunk) => {
      received += chunk.byteLength;
      if (received > maxBytes) {
        return Effect.fail(mediaTooLarge(url, maxBytes));
      }

      chunks.push(chunk);
      return Effect.void;
    });
    return Buffer.concat(chunks, received);
  });

/**
 * Fetches one media resource and returns its bytes, enforcing the size limit before, during, and
 * after transfer.
 *
 * The provider-known size rejects a file without any request; the declared `content-length` rejects
 * it before the body is read; the streamed byte count catches servers that omit or understate the
 * length.
 */
export const fetchMedia = (media: ArchiveMedia, maxBytes: number) =>
  Effect.gen(function* () {
    if (media.knownBytes !== undefined && media.knownBytes > maxBytes) {
      return yield* mediaTooLarge(media.url, maxBytes);
    }

    const response = yield* HttpClient.get(media.requestUrl ?? media.url, {
      headers: media.headers,
    });
    if (response.status < 200 || response.status >= 300) {
      return yield* new DownloadError({
        url: media.url,
        message: `HTTP ${response.status}${media.httpErrorUrl ? ` for ${media.httpErrorUrl}` : ''}`,
      });
    }

    const declaredBytes = Number(response.headers['content-length'] ?? '0');
    if (declaredBytes > maxBytes) {
      return yield* mediaTooLarge(media.url, maxBytes);
    }

    return yield* readBoundedBody(media.url, response.stream, maxBytes);
  });
