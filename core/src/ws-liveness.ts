/**
 * Server-side liveness of the client sockets on `/ws` (T79.5, docs/02 §Connection liveness).
 *
 * Every interval the number of bytes received on the socket is compared with the last check:
 * - it moved: the peer is there, nothing is sent;
 * - it did not: a WebSocket ping (protocol frame, answered below the page's JavaScript) goes out;
 * - it did not after MAX_UNANSWERED_PINGS such pings in a row: `onDead`, once.
 *
 * Bytes, not frames: a pong, any client frame and the parts of a large upload that is still
 * arriving (up to 36 MB in one frame, no pong can pass it) all count. Checks are counted, not
 * clock time, so a Core machine that slept, or a blocked event loop, is not taken for a dead peer.
 *
 * The times (30 s, 2 pings: the socket is closed 90-120 s after the last byte):
 * - 30 s is above the UI's own 20 s `ping`, so a client whose page is running never gets a
 *   server ping; a quiet one in the background gets about one a minute (battery);
 * - a phone frozen for less than 60 s (switching apps and back) keeps its socket and its turn
 *   (60, not 90: a quiet client's last byte can be up to 60 s old when the freeze starts);
 * - a notification can still go into a dead socket, but for at most 2 minutes.
 */
export const LIVENESS_INTERVAL_MS = 30_000;
export const MAX_UNANSWERED_PINGS = 2;

/** T79.3: how long a `hello` waits for the device's older socket to show a sign of life (docs/02 §Turn handover). */
export const TAKEOVER_PROBE_MS = 3_000;
const PROBE_POLL_MS = 25;

export interface ProbePeer {
  bytesRead(): number;
  ping(): void;
  /** The connection is open (not closing, not closed). */
  isOpen(): boolean;
}

/**
 * Whether the peer is there now: one ping, then true at the first byte (its pong or anything else),
 * false when none came within `timeoutMs` or the connection began to close. Never rejects.
 */
export function probe(peer: ProbePeer, timeoutMs: number = TAKEOVER_PROBE_MS): Promise<boolean> {
  if (!peer.isOpen()) return Promise.resolve(false);
  const before = peer.bytesRead();
  peer.ping();
  return new Promise((resolve) => {
    const end = (alive: boolean) => {
      clearInterval(poll);
      clearTimeout(limit);
      resolve(alive);
    };
    // Closing first: a close frame is a byte too.
    const poll = setInterval(() => {
      if (!peer.isOpen()) end(false);
      else if (peer.bytesRead() !== before) end(true);
    }, PROBE_POLL_MS);
    const limit = setTimeout(() => end(false), timeoutMs);
    poll.unref();
    limit.unref();
  });
}

export interface LivenessPeer {
  /** Total bytes received on the connection so far. */
  bytesRead(): number;
  /** Sends one WebSocket ping frame. */
  ping(): void;
  /** No byte arrived after the last allowed ping. Called at most once; the checks have stopped. */
  onDead(): void;
}

/** Starts the checks; the returned function stops them (idempotent). */
export function watchLiveness(peer: LivenessPeer, intervalMs: number = LIVENESS_INTERVAL_MS): () => void {
  let seen = peer.bytesRead();
  let unanswered = 0;
  const timer = setInterval(() => {
    const total = peer.bytesRead();
    if (total !== seen) {
      seen = total;
      unanswered = 0;
      return;
    }
    if (unanswered >= MAX_UNANSWERED_PINGS) {
      clearInterval(timer);
      peer.onDead();
      return;
    }
    unanswered += 1;
    peer.ping();
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
