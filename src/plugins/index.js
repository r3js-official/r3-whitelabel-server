/**
 * The extension seam (WHITELABEL_SERVER.md §7). The HTTP server consults this list for every
 * `/_r3/<name>` path it does not handle itself, and for every websocket upgrade.
 *
 * A plugin is {name, capability?, handleRequest?(req, res, ctx), handleUpgrade?(req, socket, head, ctx)}.
 * Its `capability` (e.g. a future `rooms`) is sent to R3 when pairing.
 *
 * v1 ships no plugin: `/_r3/rooms` (multiplayer) is reserved and answers 404.
 */
export const plugins = Object.freeze([]);
