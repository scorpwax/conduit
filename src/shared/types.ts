// Shared domain model used by both the main (Node) and renderer (React) processes.

export type ConnectionType =
  | 'local'
  | 's3'
  | 'wasabi'
  | 'sftp'
  | 'smb'
  | 'ftp'
  | 'webdav'
  | 'gdrive'
  | 'onedrive'
  | 'dropbox'
  | 'frameio'

/** Type-specific configuration for each kind of connection. */
export interface LocalConfig {
  /** Optional starting path. Defaults to the user's home directory. */
  rootPath?: string
}

export interface S3Config {
  region: string
  bucket: string
  accessKeyId: string
  /** Stored encrypted at rest via Electron safeStorage; blank when loaded into the UI. */
  secretAccessKey: string
  /** Optional custom endpoint for S3-compatible services (MinIO, R2, Wasabi, etc.). */
  endpoint?: string
  /** Use path-style addressing (required by most S3-compatible endpoints). */
  forcePathStyle?: boolean
  /** Optional prefix to treat as the connection root. */
  prefix?: string
  /** Optional path to a PEM file with an extra trusted CA (for networks that re-sign HTTPS). */
  caCertPath?: string
}

export interface SftpConfig {
  host: string
  port?: number
  username: string
  /** One of password or privateKey is required. Encrypted at rest. */
  password?: string
  /** PEM private key contents. Encrypted at rest. */
  privateKey?: string
  /** Passphrase for the private key, if any. Encrypted at rest. */
  passphrase?: string
  /** Optional starting path; defaults to the login home directory. */
  rootPath?: string
}

export interface SmbConfig {
  host: string
  /** Share name, e.g. "Public" (the part after \\host\). */
  share: string
  domain?: string
  username: string
  /** Encrypted at rest. */
  password?: string
  /** Connect anonymously as Guest (no credentials) — e.g. BlackMagic cameras. */
  guest?: boolean
  /** Optional starting path within the share. */
  rootPath?: string
}

export interface FtpConfig {
  host: string
  port?: number
  username: string
  /** Encrypted at rest. */
  password?: string
  /** Use FTPS (explicit TLS). */
  secure?: boolean
  rootPath?: string
}

export interface WebdavConfig {
  /** Base URL, e.g. https://cloud.example.com/remote.php/dav/files/me */
  url: string
  username: string
  /** Encrypted at rest. */
  password?: string
  rootPath?: string
}

/** OAuth-based cloud providers (Google Drive, later OneDrive/Dropbox). */
export interface OAuthConfig {
  /** OAuth client id from the registered app. */
  clientId: string
  /** Client secret (Google desktop apps require it; encrypted at rest). */
  clientSecret?: string
  /** Long-lived refresh token obtained after authorizing (encrypted at rest). */
  refreshToken?: string
  /** Optional starting folder path. */
  rootPath?: string
}

export interface FrameIoConfig {
  /** Adobe IMS refresh token from OAuth (encrypted at rest). */
  refreshToken?: string
}

export type ConnectionConfig =
  | LocalConfig
  | S3Config
  | SftpConfig
  | SmbConfig
  | FtpConfig
  | WebdavConfig
  | OAuthConfig
  | FrameIoConfig
  | Record<string, unknown>

/** A saved connection the user can reconnect to. */
export interface Connection {
  id: string
  name: string
  type: ConnectionType
  config: ConnectionConfig
  favorite: boolean
  color?: string
  createdAt: string
  lastUsedAt?: string
}

/** A saved shortcut to a specific folder within a connection ("favorite folder"). */
export interface Bookmark {
  id: string
  name: string
  connectionId: string
  connectionType: ConnectionType
  path: string
}

export interface FolderSizeResult {
  size: number
  latestModified: string | null
  /**
   * Bytes within `size` attributable to OS-bookkeeping files (.DS_Store,
   * AppleDouble `._*`, Thumbs.db, etc.) — informational only, so a byte
   * mismatch caused purely by incidental metadata files (which macOS/Windows
   * silently regenerate just from Finder/Explorer touching a folder on a
   * foreign filesystem) can be told apart from an actual missing-content gap.
   */
  junkBytes: number
  /** Number of files anywhere inside the folder (recursive; hidden OS junk excluded). */
  fileCount?: number
}

/** A single file or folder listing entry, normalized across all connection types. */
/** Finder-style color label. */
export type ColorLabel = 'red' | 'orange' | 'yellow' | 'green' | 'blue' | 'purple' | 'gray'

export interface FileEntry {
  /** Display name (basename). */
  name: string
  /** Full path within the connection (POSIX-style for remote, native for local). */
  path: string
  kind: 'file' | 'directory'
  size: number
  /** ISO timestamp, or null when unknown. */
  modified: string | null
  /** True for symlinks, hidden files, etc. — used for subtle UI treatment. */
  hidden?: boolean
  /** ISO timestamp of file creation, when the provider/filesystem exposes it. */
  created?: string | null
  /** S3/Wasabi storage class (e.g. STANDARD, GLACIER). */
  storageClass?: string | null
  /** S3/Wasabi ETag — a lighter-weight integrity signal than a full checksum. */
  etag?: string | null
  /** Color label: the Finder tag (macOS local files) or a Conduit-side label. */
  label?: ColorLabel | null
}

export interface ListResult {
  path: string
  entries: FileEntry[]
}

export interface DriveInfo {
  name: string
  path: string
  kind: 'internal' | 'external' | 'network' | 'home'
  totalBytes?: number
  freeBytes?: number
}

/** A reference to a location within a specific connection. */
export interface Endpoint {
  connectionId: string
  path: string
}

export type TransferStatus =
  | 'queued'
  | 'transferring'
  | 'done'
  | 'error'
  | 'canceled'

export interface TransferItem {
  id: string
  name: string
  source: Endpoint
  dest: Endpoint
  kind: 'file' | 'directory' | 'operation'
  /** Classifies operations for the "Process Complete" summary line. */
  operationType?: 'transfer' | 'download' | 'rename' | 'delete' | 'duplicate'
  bytesTotal: number
  bytesDone: number
  /** Item-count progress for operations that delete/process discrete items rather than bytes (e.g. a folder delete). */
  itemsTotal?: number
  itemsDone?: number
  status: TransferStatus
  error?: string
  /** bytes/sec, updated as it runs. */
  speed?: number
  /** Short live status shown in place of speed when no byte progress is available (e.g. direct cloud fetch). */
  note?: string
  startedAt?: number
  finishedAt?: number
  /** Byte offset to resume from (set by engine.retry when a partial file exists). */
  resumeFromOffset?: number
  /** When true, delete the source file after a successful transfer (cross-connection move). */
  deleteSourceAfter?: boolean
}

/** Request payload to enqueue a transfer of one or more items. */
export interface TransferRequest {
  sourceConnectionId: string
  destConnectionId: string
  /** Paths within the source connection to copy. */
  sourcePaths: string[]
  /** Destination directory path within the dest connection. */
  destDir: string
  /**
   * How to handle name collisions at the destination:
   * - 'replace' (default): overwrite existing files
   * - 'keepBoth': rename incoming items to a unique name
   * (skip is handled by the caller omitting those paths)
   */
  conflictPolicy?: 'replace' | 'keepBoth'
  /** Resume a previously-interrupted download from this byte offset. */
  resumeFromOffset?: number
  /** When true, each source file is deleted after it transfers successfully (cross-connection move). */
  deleteSourceAfter?: boolean
}

export interface ConnectionTestResult {
  ok: boolean
  message: string
}

export type LogLevel = 'info' | 'success' | 'warn' | 'error'
export type LogCategory = 'app' | 'transfer' | 'connection' | 'fs' | 'sync'

export interface LogEntry {
  /** Epoch milliseconds. */
  ts: number
  level: LogLevel
  category: LogCategory
  message: string
  /** "Source Name → Dest Name" for transfer/sync entries. */
  route?: string
  /** File size in bytes (transfer entries). */
  bytes?: number
  /** Average transfer speed in bytes/sec. */
  speedBps?: number
  /** Duration in milliseconds. */
  durationMs?: number
}

/** User-configurable settings persisted on the local machine. */
export interface AppSettings {
  /** Days to keep log files; 0 = never delete. */
  logRetentionDays: number
  /** Max simultaneous file transfers. Default 5. */
  transferConcurrency: number
  /** Whether to skip the quit-with-active-connections confirmation. */
  skipQuitConfirm?: boolean
  /** Default local folder for "Download" context menu action. */
  downloadDir?: string
  /** Quit the app automatically when the transfer queue empties. */
  quitAfterTransfer?: boolean
  /** Clear finished transfers from the queue automatically when all transfers complete. */
  clearTransfersAfterComplete?: boolean
  /** Automatically reduce transfer concurrency when repeated timeouts/connection errors are detected. */
  adaptiveConnectionSpeed?: boolean
  /** Show a warning banner in the Transfers panel when throughput drops below the threshold. */
  lowBandwidthWarning?: boolean
  /** Throughput threshold (bytes/sec) below which the low-bandwidth warning appears. */
  lowBandwidthThresholdBps?: number
  /** Let Frame.io fetch files straight from Wasabi/S3 (Wasabi → Frame.io) instead of relaying them through this computer. Default on. */
  directCloudTransfer?: boolean
  /** Which metadata columns show in the explorer file list, beyond Name (always shown). */
  visibleColumns?: FileListColumnKey[]
}

/** Explorer file-list column keys, in default left-to-right order after Name. */
export type FileListColumnKey = 'size' | 'type' | 'modified' | 'created' | 'path' | 'storageClass' | 'etag' | 'itemCount'

// ── Sync ─────────────────────────────────────────────────────────────────────

export type SyncMode = 'mirror' | 'copy' | 'two-way' | 'merge'
export type SyncConflictResolution = 'newer' | 'larger' | 'ask' | 'keep-both'

export interface SyncSchedule {
  type: 'interval' | 'daily' | 'weekly' | 'monthly' | 'on-launch' | 'on-connection'
  intervalMinutes?: number
  time?: string       // HH:MM for daily/weekly/monthly
  weekDay?: number    // 0=Sun..6=Sat for weekly
  monthDay?: number   // 1-31 for monthly
}

export interface SyncRunStats {
  copied: number
  deleted: number
  conflicts: number
  skipped: number
  errors: number
  bytesTransferred: number
  durationMs: number
}

export interface SyncTask {
  id: string
  name: string
  leftConnectionId: string
  leftPath: string
  rightConnectionId: string
  rightPath: string
  mode: SyncMode
  conflictResolution: SyncConflictResolution
  propagateDeletions: boolean
  syncHiddenFiles: boolean
  includeRootFolder: boolean
  schedule: SyncSchedule | null
  enabled: boolean
  lastRun: string | null
  lastRunResult: 'success' | 'partial' | 'error' | null
  lastRunStats: SyncRunStats | null
  createdAt: string
}

export type SyncAction =
  | 'copy-to-right'
  | 'copy-to-left'
  | 'delete-right'
  | 'delete-left'
  | 'conflict'
  | 'unchanged'

export interface SyncPreviewItem {
  path: string
  action: SyncAction
  leftSize?: number
  leftModified?: string | null
  rightSize?: number
  rightModified?: string | null
  conflictWinner?: 'left' | 'right' | 'keep-both' | 'skip'
  excluded: boolean
}

export interface SyncProgress {
  taskId: string
  phase: 'scanning' | 'executing'
  current: number
  total: number
  currentPath?: string
}

// ── Folder tree ───────────────────────────────────────────────────────────────

/** A node in a recursive folder tree. */
export interface TreeNode {
  name: string
  kind: 'file' | 'directory'
  size: number
  modified: string | null
  children: TreeNode[]
}

/** Result returned by the fsFolderTree IPC handler. */
export interface FolderTreeResult {
  tree: TreeNode[]
  totalFiles: number
  totalFolders: number
  totalSize: number
  /** True when the folder exceeded the 25 000-item limit and results are partial. */
  truncated: boolean
}

/** Result returned by the fsFolderContents IPC handler. */
export interface FolderContentsResult {
  files: number
  folders: number
  /** Count of OS-bookkeeping entries (.DS_Store, Thumbs.db, AppleDouble `._*`
   *  sidecar files, etc.) found and excluded from files/folders above. */
  hiddenJunk: number
}

export interface SyncRun {
  runId: string
  taskId: string
  taskName: string
  phase: 'running' | 'done' | 'error'
  progress: SyncProgress | null
  stats: SyncRunStats | null
  error: string | null
  startedAt: number
}

// ── Folder verification (Compare's recursive checksum pass) ─────────────────

export interface VerifyItem {
  connectionId: string
  path: string
  label: string
}

/** Progress of an in-app "move to folder" operation (same-connection moves). */
export interface MoveProgress {
  moveId: string
  /** 1-based index of the item being moved, and how many items in total. */
  current: number
  count: number
  /** Name of the item being moved. */
  name: string
  /** Progress within the current item (bytes, or object-weighted bytes). */
  done: number
  total: number
}

export interface VerifyProgress {
  runId: string
  done: number
  total: number
}

export interface VerifyMismatch {
  relPath: string
  reason: string
}

export interface VerifyMissing {
  relPath: string
  /** Labels of the items (from VerifyItem.label) this path is missing from. */
  missingFrom: string[]
}

export interface VerifyResult {
  runId: string
  totalChecked: number
  matched: number
  mismatched: VerifyMismatch[]
  missing: VerifyMissing[]
  canceled: boolean
  error: string | null
}

export interface UpdateInfo {
  version: string
  downloadUrl: string
  releaseUrl: string
  releaseNotes: string
}

/** UI layout state saved on quit and restored on next launch. */
export interface UiState {
  /** Window bounds (x, y may be undefined on first launch). */
  windowBounds?: { x: number; y: number; width: number; height: number }
  /** Whether the transfer panel is expanded. */
  transferPanelOpen: boolean
  /** Whether the Transfers drawer inside the panel is open. */
  transfersDrawerOpen?: boolean
  /** Whether the Syncs drawer inside the panel is open. */
  syncsDrawerOpen?: boolean
  /** Height of the transfer panel in pixels. */
  transferPanelHeight?: number
  /** Pane layout: connection + path only (no live result data). */
  panes: Array<{ connectionId: string | null; path: string }>
}
