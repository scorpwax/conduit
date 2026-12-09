import type { Readable } from 'stream'
import type { Connection, FileEntry, ListResult, ConnectionTestResult, FolderTreeResult, FolderSizeResult } from '@shared/types'

/**
 * A Provider abstracts one connection type (local disk, S3, later SFTP/SMB)
 * behind a uniform interface. The transfer engine and IPC layer talk only to
 * this interface, so adding a new backend means implementing one class.
 */
export interface Provider {
  readonly connection: Connection

  /** List the contents of a directory (or the root when path is ''). */
  list(path: string): Promise<ListResult>

  /** Stat a single entry. */
  stat(path: string): Promise<FileEntry>

  /**
   * Open a readable stream for a file. When offset > 0, the stream begins
   * at that byte position (used to resume interrupted downloads).
   * Returned `size` is always the TOTAL file size, not the remaining bytes.
   */
  createReadStream(path: string, offset?: number): Promise<{ stream: Readable; size: number }>

  /**
   * Write a file from a readable stream. Implementations should call
   * onProgress with the cumulative number of bytes written (including
   * appendFromOffset) when possible.
   * When appendFromOffset > 0, the provider appends to an existing file
   * instead of overwriting it (used for resumable downloads).
   */
  writeFile(
    path: string,
    body: Readable,
    size: number,
    onProgress?: (bytesWritten: number) => void,
    appendFromOffset?: number
  ): Promise<void>

  /** Ensure a directory exists (recursively). No-op for object stores. */
  mkdir(path: string): Promise<void>

  /** Create an empty file at path (creating parent dirs as needed). */
  createFile(path: string): Promise<void>

  /**
   * Delete a file or directory (recursive for directories). Providers that
   * delete in discrete steps (e.g. S3 batch-deleting objects under a prefix)
   * should call onProgress(done, total) as they go so the UI can show real
   * progress instead of an indeterminate spinner.
   */
  delete(path: string, kind: 'file' | 'directory', onProgress?: (done: number, total: number) => void): Promise<void>

  /** Rename an entry in place to newName (basename only, same directory). */
  rename(path: string, newName: string): Promise<void>

  /** True if something exists at path. Used for overwrite/keep-both checks. */
  exists(path: string): Promise<boolean>

  /** Join path segments using this provider's separator semantics. */
  join(...segments: string[]): string

  /** The parent directory of a path, or null at the root. */
  parent(path: string): string | null

  /** Verify the connection is reachable / credentials are valid. */
  test(): Promise<ConnectionTestResult>

  /**
   * For providers backed by a local filesystem path (local drives, SMB mounts),
   * returns the OS path that serves as the connection root. Triggers the mount
   * if needed (e.g. SMB). Returns null for cloud/remote-only providers.
   */
  getLocalRoot?(): Promise<string | null>

  /**
   * Optional: a temporary, signed https URL from which another service can fetch
   * the file directly (S3/Wasabi presigned GET). Never log the result — it embeds a signature.
   */
  getDownloadUrl?(path: string, ttlSeconds: number): Promise<string>

  /**
   * Optional: the most files that should be written to this destination at once, whatever the
   * user's global Concurrent Transfers setting is. `viaDirect` is true when the file will be
   * fetched by the destination itself (nothing passes through this computer), which is cheap.
   */
  writeConcurrencyLimit?(viaDirect: boolean): number

  /**
   * Optional: a quick, read-only network check (DNS + TCP connect) used when connection
   * failures pile up, so the log says what is unreachable. Returns one line of text.
   */
  diagnose?(): Promise<string>

  /**
   * Optional: have the destination service fetch `url` itself instead of receiving
   * the bytes from us. Resolves true when the file was imported; false when the
   * caller should fall back to a normal upload (nothing is left behind in that case).
   */
  importFromUrl?(
    path: string,
    url: string,
    size: number,
    onProgress: ((bytesWritten: number) => void) | undefined,
    isCanceled: () => boolean
  ): Promise<boolean>

  /**
   * Return a checksum for the file at path. Returns null for providers that
   * don't support checksums.
   *
   * S3/Wasabi return the raw ETag: a plain MD5 hex digest for objects
   * uploaded as a single part, or `<hash>-<partCount>` for multipart uploads
   * (MD5 of the concatenated per-part MD5s, which is NOT comparable to a
   * plain whole-file MD5). When `multipart` is supplied, local-filesystem
   * providers should compute the matching multipart-style hash instead —
   * split the file into `partSizeBytes`-sized chunks (last chunk is
   * whatever remains), MD5 each chunk, MD5 the concatenation of those
   * digests, and return the result in the same `<hash>-<partCount>` format
   * (with partCount derived from how many chunks that produced) — so a
   * large file that went through S3 multipart upload can still be verified
   * byte-for-byte against its local source. Note: `partSizeBytes` must be
   * the ACTUAL part size the upload used — it can't be reliably recovered
   * from the ETag's part count alone, since the last part is a remainder,
   * not a fixed fraction of the file size.
   */
  checksum?(path: string, multipart?: { partSizeBytes: number }): Promise<string | null>

  /**
   * Move a file or folder to a new full path without streaming its data through
   * this machine (e.g. S3/Wasabi server-side copy + delete). Optional — when
   * absent, callers fall back to read → write → delete.
   */
  move?(
    srcPath: string,
    destPath: string,
    kind: 'file' | 'directory',
    onProgress?: (done: number, total: number) => void
  ): Promise<void>

  /**
   * Return the total byte size of all objects under a folder path, plus the
   * most-recent modification date among them. Null when not supported.
   */
  folderSize?(path: string): Promise<FolderSizeResult | null>

  /**
   * Build a full recursive file tree for a folder. Providers with efficient
   * bulk-listing (e.g. S3 ListObjectsV2 without delimiter) should implement
   * this; others fall back to the generic recursive list() loop in the IPC handler.
   */
  folderTree?(path: string): Promise<FolderTreeResult>

  /**
   * Stream every entry (files AND folders) under `path`, recursively, for
   * Advanced Search. Providers with something faster than a folder-by-folder
   * walk implement this (S3: one flat ListObjectsV2; local: parallel readdir);
   * everything else is walked generically via list() in main/search.ts.
   *
   * Entries with `size === -1` have not been stat'd yet (the walker skipped
   * the cost because most entries never match) — the caller stats survivors.
   */
  walk?(path: string, onEntries: (entries: FileEntry[]) => void, opts: WalkOptions): Promise<void>
}

export interface WalkOptions {
  signal: AbortSignal
  /** Don't descend into dot-folders (a big win on local disks). */
  skipHiddenDirs: boolean
  onFolders?: (done: number, queued: number) => void
}
