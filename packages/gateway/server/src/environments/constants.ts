import { DEFAULT_BROWSER_TOKEN_SCOPES } from "@t3code-gateway/contracts/schemas";

export const DEFAULT_ENVIRONMENT_BROWSER_TOKEN_SCOPES = [...DEFAULT_BROWSER_TOKEN_SCOPES];

// An admin token can only issue scopes it holds, so it carries every scope the gateway hands out.
export const ADMIN_TOKEN_SCOPES = [
  ...DEFAULT_BROWSER_TOKEN_SCOPES,
  "access:read",
  "access:write",
  "relay:write",
] as const;

export const ADMIN_TOKEN_ROTATION_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;
export const ADMIN_TOKEN_SWEEP_INTERVAL = "1 hour";
export const ADMIN_TOKEN_SWEEP_TIMEOUT = "30 seconds";
export const ADMIN_TOKEN_SWEEP_CONCURRENCY = 4;
export const CLIENT_SESSIONS_RECONCILE_INTERVAL = "1 minute";
export const CLIENT_SESSIONS_RETRY_INTERVAL = "15 seconds";
export const PEER_LINKS_RECONCILE_INTERVAL = "5 minutes";
/** How long a pair whose last attempt failed waits before the gateway tries it again. */
export const PEER_LINKS_RETRY_INTERVAL = "15 minutes";
/** A link this close to its end is made again; T3 Code gives a link 30 days and renews a used one. */
export const PEER_LINKS_RELINK_WINDOW = "7 days";
export const PEER_LINKS_SOURCE_TIMEOUT = "2 minutes";
/**
 * How long one call to an environment (listing, minting a pairing code, linking, unlinking) may
 * take, so a target that never answers fails its own pair instead of using up the source's time.
 */
export const PEER_LINKS_CALL_TIMEOUT = "30 seconds";
export const PEER_LINKS_CONCURRENCY = 4;
/** How long removing an environment waits on it to drop the links the gateway made there. */
export const PEER_LINKS_FORGET_TIMEOUT = "15 seconds";
