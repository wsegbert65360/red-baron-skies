/**
 * Baked-in public relay for Shared mode.
 *
 * Leave empty to keep the current behaviour: Shared mode uses BroadcastChannel
 * (two tabs, same browser) unless the player passes `?relay=wss://…` or the
 * build sets `VITE_RELAY_URL`.
 *
 * After `cd server/cf-relay && npm run deploy`, put the printed
 * `wss://rbs-cell-relay.<account>.workers.dev` here and rebuild, so every
 * player gets cross-browser cells without hand-editing a URL. Precedence is
 * still `?relay=` → `VITE_RELAY_URL` → this default.
 */
export const RELAY_URL_DEFAULT = '';
