/** How long a request key is answered (withHttpIdempotency). No imports: the pages use it too. */

/** How long the server replays a key's first answer; after that the same key is a new request. */
export const KEY_TTL_HOURS = 24;
/** How long a page takes a key as still answered: an hour less, for the clocks. */
export const KEY_ANSWERS_MS = (KEY_TTL_HOURS - 1) * 60 * 60 * 1000;
