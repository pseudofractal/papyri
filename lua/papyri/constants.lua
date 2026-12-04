--- Named protocol, timing, and limit values shared across the plugin modules.
return {
  ATTACH_COALESCE_MS = 20,
  HEARTBEAT_MS = 5000,
  MAX_TYPST_PATHS = 64,
  SUPPRESS_NS = 250 * 1e6,
  MS_PER_SECOND = 1000,
  NS_PER_MS = 1e6,
  -- Owner-only permissions for the launch lock file.
  PRIVATE_FILE_MODE = tonumber('600', 8),
  DEFAULT_LAUNCH_TIMEOUT_MS = 15000,
  MIN_LAUNCH_TIMEOUT_MS = 100,
  MAX_LAUNCH_TIMEOUT_MS = 60000,
  LAUNCH_CONNECT_RETRY_MS = 100,
  LAUNCH_SOCKET_POLL_MS = 50,
  -- A lock older than the larger of these bounds belongs to a crashed launcher.
  MIN_STALE_LAUNCH_LOCK_SECONDS = 60,
  STALE_LAUNCH_LOCK_TIMEOUTS = 2,
  MAX_DEBOUNCE_MS = 5000,
  MIN_MAX_REQUEST_BYTES = 1024,
  -- Keep in sync with `MAX_ATTACHMENT_REQUEST_BYTES` in src/lib/limits.ts.
  DEFAULT_MAX_REQUEST_BYTES = 31 * 1024 * 1024,
}
