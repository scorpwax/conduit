import { Readable } from 'stream'
import http from 'http'
import https from 'https'
import {
  S3Client,
  ListObjectsV2Command,
  GetObjectCommand,
  type GetObjectCommandInput,
  HeadObjectCommand,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  CreateMultipartUploadCommand,
  UploadPartCopyCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand
} from '@aws-sdk/client-s3'
import { Upload } from '@aws-sdk/lib-storage'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { NodeHttpHandler } from '@smithy/node-http-handler'
import { readFileSync } from 'fs'
import dns from 'dns'
import net from 'net'
import { caListWithFile } from '../tlsTrust'
import type { Connection, FileEntry, ListResult, ConnectionTestResult, S3Config, TreeNode, FolderTreeResult, FolderSizeResult } from '@shared/types'
import { isJunkEntryName, isHiddenJunkEntryName } from '../junkFiles'
import { computeMultipartPartSize } from '@shared/transferConstants'
import type { Provider, WalkOptions } from './types'

/** Real AWS region ids — used to flag likely S3-compatible configs missing an endpoint. */
const AWS_REGIONS = new Set([
  'us-east-1', 'us-east-2', 'us-west-1', 'us-west-2',
  'af-south-1', 'ap-east-1', 'ap-south-1', 'ap-south-2',
  'ap-southeast-1', 'ap-southeast-2', 'ap-southeast-3', 'ap-southeast-4',
  'ap-northeast-1', 'ap-northeast-2', 'ap-northeast-3',
  'ca-central-1', 'ca-west-1',
  'eu-west-1', 'eu-west-2', 'eu-west-3', 'eu-central-1', 'eu-central-2',
  'eu-north-1', 'eu-south-1', 'eu-south-2',
  'il-central-1', 'me-south-1', 'me-central-1', 'sa-east-1'
])

/**
 * S3 provider. Paths are object keys within the bucket, using '/' separators.
 * "Directories" are synthesized from common prefixes; a zero-byte key ending
 * in '/' acts as an explicit folder marker (created by mkdir).
 */
export class S3Provider implements Provider {
  private client: S3Client
  private cfg: S3Config

  constructor(public readonly connection: Connection) {
    this.cfg = connection.config as S3Config
    // Keep-alive agent: reuses TLS connections across requests to the same host.
    // maxSockets 75: uploads run queueSize=6 parts × 2 concurrent files = 12 upload
    // connections; downloads are single-stream × 2 concurrent files = 2 connections;
    // remainder covers list/stat/mkdir/delete headroom.
    let ca: string[] | undefined
    if (this.cfg.caCertPath) {
      try {
        ca = caListWithFile(readFileSync(this.cfg.caCertPath, 'utf-8'))
      } catch (err) {
        throw new Error(`Cannot read custom CA certificate "${this.cfg.caCertPath}": ${(err as Error).message}`)
      }
    }
    const agent = new https.Agent({ keepAlive: true, maxSockets: 75, ...(ca ? { ca } : {}) })
    this.client = new S3Client({
      region: this.cfg.region,
      endpoint: this.cfg.endpoint || undefined,
      forcePathStyle: this.cfg.forcePathStyle ?? !!this.cfg.endpoint,
      credentials: {
        accessKeyId: this.cfg.accessKeyId,
        secretAccessKey: this.cfg.secretAccessKey
      },
      // Prevents "Only the last chunk is allowed to have a size less than 8192 bytes"
      // errors from Wasabi/S3 when chunked-transfer-encoded streams produce small tail chunks.
      requestStreamBufferSize: 256 * 1024,
      requestHandler: new NodeHttpHandler({
        connectionTimeout: 20_000,
        socketTimeout: 0,
        httpsAgent: agent,
        httpAgent: agent as unknown as http.Agent
      })
    })
  }

  /** Normalize a folder prefix to end with a single slash (or be empty). */
  private asPrefix(path: string): string {
    const p = (path || this.cfg.prefix || '').replace(/^\/+/, '')
    if (p === '') return ''
    return p.endsWith('/') ? p : p + '/'
  }

  async list(path: string): Promise<ListResult> {
    const Prefix = this.asPrefix(path)
    const entries: FileEntry[] = []
    let ContinuationToken: string | undefined

    do {
      const res = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.cfg.bucket,
          Prefix,
          Delimiter: '/',
          ContinuationToken
        })
      )

      for (const cp of res.CommonPrefixes ?? []) {
        if (!cp.Prefix) continue
        const name = cp.Prefix.slice(Prefix.length).replace(/\/$/, '')
        if (!name) continue
        entries.push({
          name,
          path: cp.Prefix.replace(/\/$/, ''),
          kind: 'directory',
          size: 0,
          modified: null
        })
      }

      for (const obj of res.Contents ?? []) {
        if (!obj.Key || obj.Key === Prefix) continue // skip the folder marker itself
        const name = obj.Key.slice(Prefix.length)
        if (!name || name.endsWith('/')) continue // nested marker
        entries.push({
          name,
          path: obj.Key,
          kind: 'file',
          size: obj.Size ?? 0,
          modified: obj.LastModified ? obj.LastModified.toISOString() : null,
          storageClass: obj.StorageClass ?? null,
          etag: obj.ETag ? obj.ETag.replace(/"/g, '') : null
        })
      }

      ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (ContinuationToken)

    // Folders first, then files, each alphabetical.
    entries.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    return { path: Prefix.replace(/\/$/, ''), entries }
  }

  async stat(path: string): Promise<FileEntry> {
    const key = path.replace(/^\/+/, '').replace(/\/$/, '')
    const name = key.split('/').pop() || key

    // 1. Try as an exact file object.
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key })
      )
      return {
        name,
        path: key,
        kind: 'file',
        size: res.ContentLength ?? 0,
        modified: res.LastModified ? res.LastModified.toISOString() : null,
        storageClass: res.StorageClass ?? null,
        etag: res.ETag ? res.ETag.replace(/"/g, '') : null
      }
    } catch { /* not a file — fall through */ }

    // 2. Try as an explicit folder marker (key + '/').
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key + '/' })
      )
      return { name, path: key, kind: 'directory', size: 0, modified: null }
    } catch { /* no marker — check if it's a virtual prefix */ }

    // 3. Any objects under this prefix → it's a virtual directory.
    const prefix = key + '/'
    const res = await this.client.send(
      new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: prefix, MaxKeys: 1 })
    )
    if ((res.KeyCount ?? 0) > 0) {
      return { name, path: key, kind: 'directory', size: 0, modified: null }
    }

    throw Object.assign(new Error(`Not found: ${key}`), { code: 'ENOENT' })
  }

  async createReadStream(path: string, offset = 0): Promise<{ stream: Readable; size: number }> {
    const key = path.replace(/^\/+/, '')
    const params: GetObjectCommandInput = { Bucket: this.cfg.bucket, Key: key }
    if (offset > 0) params.Range = `bytes=${offset}-`
    const res = await this.client.send(new GetObjectCommand(params))
    // When using a Range request, ContentLength is the remaining bytes, not the total.
    // Adding the offset back gives the true total size for progress display.
    const size = (res.ContentLength ?? 0) + offset
    return { stream: res.Body as Readable, size }
  }

  async getDownloadUrl(path: string, ttlSeconds: number): Promise<string> {
    const key = path.replace(/^\/+/, '')
    return getSignedUrl(this.client, new GetObjectCommand({ Bucket: this.cfg.bucket, Key: key }), { expiresIn: ttlSeconds })
  }

  async writeFile(
    path: string,
    body: Readable,
    size: number,
    onProgress?: (bytesWritten: number) => void
  ): Promise<void> {
    const key = path.replace(/^\/+/, '')

    // Large files (>50 MB): multipart upload via @aws-sdk/lib-storage.
    // Each 16 MB part is acknowledged by the server independently — httpUploadProgress
    // fires after each ACK, so bytesDone advances as bytes are confirmed on the server
    // (not just buffered locally). This gives genuine, continuously-updating progress
    // with no extended "waiting for server" phase at the end.
    //
    // The S3CompatHandler on this.client strips the `Expires` header before
    // deserialization, fixing the Wasabi ISO 8601 header issue that previously caused
    // CreateMultipartUpload to fail.
    const MULTIPART_THRESHOLD = 50 * 1024 * 1024
    if (size > MULTIPART_THRESHOLD) {
      const upload = new Upload({
        client: this.client,
        params: { Bucket: this.cfg.bucket, Key: key, Body: body, ContentLength: size },
        // 32 MB parts × 6 parallel = 192 MB in-flight at once (Cyberduck uses
        // similar settings; this is the main lever for upload throughput) —
        // except for a file large enough that 32 MB parts would exceed S3's
        // 10,000-part-per-upload cap (~312.5 GiB), where this scales the part
        // size up so the upload doesn't fail partway through with "Part
        // number must be an integer between 1 and 10000, inclusive."
        partSize: computeMultipartPartSize(size),
        queueSize: 6,
        leavePartsOnError: false
      })
      if (onProgress) {
        upload.on('httpUploadProgress', (progress) => {
          if (progress.loaded != null) {
            try { onProgress(progress.loaded) } catch { /* renderer may have closed */ }
          }
        })
      }
      await upload.done()
      if (onProgress) try { onProgress(size) } catch {}
      return
    }

    // Small files (≤50 MB): buffer into memory before PutObjectCommand.
    // Passing a Node.js Readable to PutObjectCommand causes the AWS SDK v3 to use
    // Transfer-Encoding: chunked even when ContentLength is set. Wasabi rejects chunks
    // smaller than 8192 bytes ("Only the last chunk is allowed…"). Buffering first gives
    // the SDK a concrete Buffer body so it sends a plain Content-Length request instead.
    if (!size) throw new Error(`Cannot upload "${key}": file size is unknown or zero`)
    const chunks: Buffer[] = []
    let buffered = 0
    await new Promise<void>((resolve, reject) => {
      body.on('data', (chunk: Buffer) => {
        chunks.push(chunk)
        buffered += chunk.length
        try { onProgress?.(buffered) } catch { /* renderer may have closed */ }
      })
      body.on('end', resolve)
      body.on('error', reject)
    })
    const buf = Buffer.concat(chunks)
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.cfg.bucket,
        Key: key,
        Body: buf,
        ContentLength: buf.length
      })
    )
    try { onProgress?.(size) } catch { /* renderer may have closed */ }
  }

  async mkdir(path: string): Promise<void> {
    const key = this.asPrefix(path)
    if (!key) return
    await this.client.send(
      new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: '', ContentLength: 0 })
    )
  }

  async createFile(path: string): Promise<void> {
    const key = path.replace(/^\/+/, '')
    await this.client.send(new PutObjectCommand({ Bucket: this.cfg.bucket, Key: key, Body: '', ContentLength: 0 }))
  }

  async delete(
    path: string,
    kind: 'file' | 'directory',
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    const key = path.replace(/^\/+/, '')
    if (kind === 'file') {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }))
      return
    }
    // Directory: collect every key under the prefix FIRST, then delete in
    // batches of 1000 — same fix as rename() below. Deleting while still
    // paginating the listing shifts S3's continuation token and silently
    // skips objects (the exact bug fixed for rename in v1.24.2).
    const prefix = key.endsWith('/') ? key : key + '/'
    const allKeys: string[] = []
    let ContinuationToken: string | undefined
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: prefix, ContinuationToken })
      )
      for (const o of res.Contents ?? []) if (o.Key) allKeys.push(o.Key)
      ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (ContinuationToken)

    const total = allKeys.length
    let done = 0
    onProgress?.(done, total)
    for (let i = 0; i < allKeys.length; i += 1000) {
      const batch = allKeys.slice(i, i + 1000).map((Key) => ({ Key }))
      await this.client.send(
        new DeleteObjectsCommand({ Bucket: this.cfg.bucket, Delete: { Objects: batch } })
      )
      done += batch.length
      onProgress?.(done, total)
    }
  }

  /**
   * Server-side move: CopyObject/UploadPartCopy each object to its new key,
   * then delete the originals. Nothing is downloaded or re-uploaded. Originals
   * are only deleted once EVERY copy has succeeded, so a failure part-way
   * leaves the source intact (worst case: some extra copies at the destination).
   */
  async move(
    srcPath: string,
    destPath: string,
    kind: 'file' | 'directory',
    onProgress?: (done: number, total: number) => void
  ): Promise<void> {
    const srcKey = srcPath.replace(/^\/+/, '').replace(/\/+$/, '')
    const dstKey = destPath.replace(/^\/+/, '').replace(/\/+$/, '')

    if (kind === 'file') {
      onProgress?.(0, 1)
      await this.copyObject(srcKey, dstKey)
      await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: srcKey }))
      onProgress?.(1, 1)
      return
    }

    const srcPrefix = srcKey + '/'
    const dstPrefix = dstKey + '/'

    // Collect every key first (see delete()/rename(): never modify while paginating).
    const objects: { key: string; size: number }[] = []
    let ContinuationToken: string | undefined
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: srcPrefix, ContinuationToken })
      )
      for (const o of res.Contents ?? []) if (o.Key) objects.push({ key: o.Key, size: o.Size ?? 0 })
      ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (ContinuationToken)

    // Copy with modest concurrency. Includes the folder's own "name/" marker
    // object, if any, so empty folders move too.
    // Progress is weighted by bytes (+1 per object so zero-byte markers count).
    // The delete pass is the final slice, so the bar only hits 100% when done.
    const copyTotal = objects.reduce((sum, o) => sum + o.size + 1, 0)
    const total = copyTotal + objects.length
    let done = 0
    onProgress?.(0, total)
    const CONCURRENCY = 8
    let next = 0
    const worker = async (): Promise<void> => {
      while (next < objects.length) {
        const o = objects[next++]
        await this.copyObject(o.key, dstPrefix + o.key.slice(srcPrefix.length), o.size)
        done += o.size + 1
        onProgress?.(done, total)
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, objects.length) }, worker))

    // Make sure the destination shows up as a folder even if the source had no marker.
    if (!objects.some((o) => o.key === srcPrefix)) await this.mkdir(dstKey)

    for (let i = 0; i < objects.length; i += 1000) {
      const batch = objects.slice(i, i + 1000).map((o) => ({ Key: o.key }))
      await this.client.send(new DeleteObjectsCommand({ Bucket: this.cfg.bucket, Delete: { Objects: batch } }))
      done += batch.length
      onProgress?.(done, total)
    }
  }

  /** Build a CopySource that keeps path separators but escapes each segment. */
  private copySource(key: string): string {
    return `${this.cfg.bucket}/${key.split('/').map(encodeURIComponent).join('/')}`
  }

  async rename(path: string, newName: string): Promise<void> {
    const key = path.replace(/^\/+/, '')
    const parent = key.includes('/') ? key.slice(0, key.lastIndexOf('/') + 1) : ''

    // If an exact object exists it's a file; otherwise treat as a folder prefix.
    const isFile = await this.headExists(key)
    if (isFile) {
      const newKey = parent + newName
      await this.copyObject(key, newKey)
      await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: key }))
      return
    }

    const oldPrefix = key.endsWith('/') ? key : key + '/'
    const newPrefix = parent + newName + '/'

    // Collect ALL keys first across all pages before modifying anything.
    // Deleting while paginating corrupts the continuation token and causes
    // some objects to be skipped (left in the old location).
    const allObjects: { key: string; size: number }[] = []
    let ContinuationToken: string | undefined
    do {
      const res = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: oldPrefix, ContinuationToken })
      )
      for (const o of res.Contents ?? []) {
        allObjects.push({ key: o.Key!, size: o.Size ?? 0 })
      }
      ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (ContinuationToken)

    // Copy all objects to the new prefix, then delete all originals.
    for (const { key: srcKey, size } of allObjects) {
      const rel = srcKey.slice(oldPrefix.length)
      await this.copyObject(srcKey, newPrefix + rel, size)
    }
    for (const { key: srcKey } of allObjects) {
      await this.client.send(new DeleteObjectCommand({ Bucket: this.cfg.bucket, Key: srcKey }))
    }
  }

  /**
   * Copy a single S3 object. Uses CopyObject for files ≤ 5 GB and multipart
   * copy for larger files (S3 rejects CopyObject above that limit).
   */
  private async copyObject(srcKey: string, dstKey: string, knownSize?: number): Promise<void> {
    const COPY_LIMIT = 5 * 1024 * 1024 * 1024 // 5 GB

    // Resolve size if not supplied by the caller.
    let size = knownSize
    if (size === undefined) {
      const head = await this.client.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: srcKey }))
      size = head.ContentLength ?? 0
    }

    if (size <= COPY_LIMIT) {
      await this.client.send(
        new CopyObjectCommand({ Bucket: this.cfg.bucket, CopySource: this.copySource(srcKey), Key: dstKey })
      )
      return
    }

    // Multipart copy for files > 5 GB.
    const { UploadId } = await this.client.send(
      new CreateMultipartUploadCommand({ Bucket: this.cfg.bucket, Key: dstKey })
    )
    if (!UploadId) throw new Error('Failed to create multipart upload')

    const partSize = computeMultipartPartSize(size, 128 * 1024 * 1024)
    const parts: { PartNumber: number; ETag: string }[] = []
    try {
      let offset = 0
      let partNumber = 1
      while (offset < size) {
        const end = Math.min(offset + partSize - 1, size - 1)
        const res = await this.client.send(
          new UploadPartCopyCommand({
            Bucket: this.cfg.bucket,
            Key: dstKey,
            UploadId,
            PartNumber: partNumber,
            CopySource: this.copySource(srcKey),
            CopySourceRange: `bytes=${offset}-${end}`
          })
        )
        parts.push({ PartNumber: partNumber, ETag: res.CopyPartResult?.ETag ?? '' })
        offset += partSize
        partNumber++
      }
      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.cfg.bucket,
          Key: dstKey,
          UploadId,
          MultipartUpload: { Parts: parts }
        })
      )
    } catch (err) {
      await this.client.send(
        new AbortMultipartUploadCommand({ Bucket: this.cfg.bucket, Key: dstKey, UploadId })
      ).catch(() => undefined)
      throw err
    }
  }

  async checksum(path: string): Promise<string | null> {
    const key = path.replace(/^\/+/, '')
    try {
      const res = await this.client.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }))
      return res.ETag ? res.ETag.replace(/"/g, '') : null
    } catch {
      return null
    }
  }

  async folderSize(path: string): Promise<FolderSizeResult | null> {
    const prefix = path.replace(/^\/+/, '').replace(/\/$/, '') + '/'
    let totalSize = 0
    let junkBytes = 0
    let fileCount = 0
    let latestMs = 0
    let ContinuationToken: string | undefined
    try {
      do {
        const res = await this.client.send(
          new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: prefix, ContinuationToken })
        )
        for (const obj of res.Contents ?? []) {
          const size = obj.Size ?? 0
          totalSize += size
          const name = (obj.Key ?? '').split('/').pop() ?? ''
          if (isJunkEntryName(name)) junkBytes += size
          // Folder placeholder keys ("a/b/") aren't files.
          if (name && !isHiddenJunkEntryName(name, process.platform)) fileCount++
          const ms = obj.LastModified?.getTime() ?? 0
          if (ms > latestMs) latestMs = ms
        }
        ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined
      } while (ContinuationToken)
    } catch {
      return null
    }
    return { size: totalSize, junkBytes, fileCount, latestModified: latestMs > 0 ? new Date(latestMs).toISOString() : null }
  }

  /**
   * Whole-prefix listing with no delimiter: ~1000 objects per round trip, so
   * a bucket with a million keys is ~1000 requests regardless of how deep the
   * folders go. Folders are synthesized from key prefixes (S3 only stores
   * keys), emitted the first time each one is seen.
   */
  async walk(path: string, onEntries: (entries: FileEntry[]) => void, opts: WalkOptions): Promise<void> {
    const Prefix = this.asPrefix(path)
    const seenDirs = new Set<string>()
    let ContinuationToken: string | undefined

    do {
      if (opts.signal.aborted) return
      const res = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix, ContinuationToken }),
        { abortSignal: opts.signal }
      )
      const batch: FileEntry[] = []
      for (const obj of res.Contents ?? []) {
        const key = obj.Key
        if (!key || key === Prefix) continue
        const rel = key.slice(Prefix.length)
        const parts = rel.split('/')
        const isMarker = key.endsWith('/')
        // Every folder along this key (for a "a/b/" marker that includes b itself).
        const dirDepth = parts.length - 1
        let acc = Prefix
        for (let i = 0; i < dirDepth; i++) {
          acc += parts[i] + '/'
          if (!parts[i] || seenDirs.has(acc)) continue
          seenDirs.add(acc)
          batch.push({ name: parts[i], path: acc.replace(/\/$/, ''), kind: 'directory', size: 0, modified: null })
        }
        if (isMarker) continue
        batch.push({
          name: parts[parts.length - 1],
          path: key,
          kind: 'file',
          size: obj.Size ?? 0,
          modified: obj.LastModified ? obj.LastModified.toISOString() : null,
          storageClass: obj.StorageClass ?? null,
          etag: obj.ETag ? obj.ETag.replace(/"/g, '') : null
        })
      }
      if (batch.length) onEntries(batch)
      ContinuationToken = res.IsTruncated ? res.NextContinuationToken : undefined
    } while (ContinuationToken)
  }

  async folderTree(path: string): Promise<FolderTreeResult> {
    const prefix = path.replace(/^\/+/, '').replace(/\/$/, '') + '/'
    const MAX = 25000
    const flat: Array<{ relKey: string; size: number; modified: string | null }> = []
    let ContinuationToken: string | undefined
    let truncated = false

    do {
      const res = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: prefix, ContinuationToken })
      )
      for (const obj of res.Contents ?? []) {
        if (!obj.Key) continue
        const relKey = obj.Key.slice(prefix.length)
        if (!relKey || relKey.endsWith('/')) continue // skip folder markers
        flat.push({ relKey, size: obj.Size ?? 0, modified: obj.LastModified?.toISOString() ?? null })
        if (flat.length >= MAX) { truncated = true; break }
      }
      ContinuationToken = res.IsTruncated && !truncated ? res.NextContinuationToken : undefined
    } while (ContinuationToken)

    // Reconstruct tree from flat key list
    const nodeMap = new Map<string, TreeNode>()
    const root: TreeNode[] = []
    let totalFiles = 0, totalFolders = 0, totalSize = 0

    for (const { relKey, size, modified } of flat) {
      const parts = relKey.split('/')
      let currentList = root
      let currentPath = ''

      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]
        const isFile = i === parts.length - 1
        currentPath = currentPath ? `${currentPath}/${part}` : part

        if (isFile) {
          currentList.push({ name: part, kind: 'file', size, modified, children: [] })
          totalFiles++
          totalSize += size
        } else {
          let dir = nodeMap.get(currentPath)
          if (!dir) {
            dir = { name: part, kind: 'directory', size: 0, modified: null, children: [] }
            nodeMap.set(currentPath, dir)
            currentList.push(dir)
            totalFolders++
          }
          currentList = dir.children
        }
      }
    }

    function sortLevel(nodes: TreeNode[]): void {
      nodes.sort((a, b) => a.kind !== b.kind ? (a.kind === 'directory' ? -1 : 1) : a.name.localeCompare(b.name))
      for (const n of nodes) if (n.children.length) sortLevel(n.children)
    }
    sortLevel(root)

    return { tree: root, totalFiles, totalFolders, totalSize, truncated }
  }

  private async headExists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.cfg.bucket, Key: key }))
      return true
    } catch {
      return false
    }
  }

  async exists(path: string): Promise<boolean> {
    const key = path.replace(/^\/+/, '')
    if (await this.headExists(key)) return true
    // Maybe it's a folder prefix with objects under it.
    const prefix = key.endsWith('/') ? key : key + '/'
    const res = await this.client.send(
      new ListObjectsV2Command({ Bucket: this.cfg.bucket, Prefix: prefix, MaxKeys: 1 })
    )
    return (res.KeyCount ?? 0) > 0
  }

  join(...segments: string[]): string {
    return segments
      .filter((s) => s !== '')
      .join('/')
      .replace(/\/{2,}/g, '/')
  }

  parent(path: string): string | null {
    const trimmed = path.replace(/\/$/, '')
    const root = (this.cfg.prefix || '').replace(/\/$/, '')
    if (trimmed === root || trimmed === '') return null
    const idx = trimmed.lastIndexOf('/')
    if (idx < 0) return ''
    const up = trimmed.slice(0, idx)
    return up.length < root.length ? root : up
  }

  /** DNS + TCP-connect check of the storage endpoint, for the log when connections keep failing. */
  async diagnose(): Promise<string> {
    let host: string
    let port = 443
    try {
      const u = new URL(this.cfg.endpoint || `https://s3.${this.cfg.region}.amazonaws.com`)
      host = u.hostname
      if (u.port) port = Number(u.port)
      else if (u.protocol === 'http:') port = 80
    } catch {
      return 'endpoint is not a valid URL'
    }
    const t0 = Date.now()
    let addr: string
    try {
      addr = (await dns.promises.lookup(host)).address
    } catch (err) {
      return `DNS lookup of ${host} failed (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}) — this computer can't resolve the name (network, DNS or VPN problem)`
    }
    const dnsMs = Date.now() - t0
    return await new Promise<string>((resolve) => {
      const t1 = Date.now()
      const sock = net.connect({ host: addr, port, timeout: 8000 })
      const done = (msg: string): void => { sock.destroy(); resolve(msg) }
      sock.once('connect', () => done(`${host} reachable — DNS ${dnsMs} ms, TCP connect ${Date.now() - t1} ms (the network path is fine; the problem is further up, e.g. throttling or too many open connections)`))
      sock.once('timeout', () => done(`DNS ok (${addr}, ${dnsMs} ms) but TCP connect to ${host}:${port} timed out after 8 s — something between this computer and ${host} is dropping the connection (firewall, ISP or the endpoint)`))
      sock.once('error', (err: NodeJS.ErrnoException) => done(`DNS ok (${addr}) but TCP connect to ${host}:${port} failed (${err.code ?? err.message})`))
    })
  }

  async test(): Promise<ConnectionTestResult> {
    // Catch the most common misconfiguration before making a confusing DNS call:
    // a non-AWS region with no endpoint (e.g. Wasabi's us-central-1) would resolve
    // to a nonexistent AWS host.
    if (!this.cfg.endpoint && !AWS_REGIONS.has(this.cfg.region)) {
      return {
        ok: false,
        message: `“${this.cfg.region}” isn’t an AWS region. If this is Wasabi, Cloudflare R2, MinIO, etc., set the Endpoint (click the “Wasabi” button for Wasabi).`
      }
    }
    if (/wasabisys\.com|amazonaws\.com|\.r2\.|digitaloceanspaces/.test(this.cfg.bucket)) {
      return {
        ok: false,
        message: `The Bucket field looks like a server address. It should be just your bucket name — put “${this.cfg.bucket}” in the Endpoint field instead.`
      }
    }
    try {
      await this.client.send(
        new ListObjectsV2Command({ Bucket: this.cfg.bucket, MaxKeys: 1 })
      )
      return { ok: true, message: `Connected to ${this.cfg.bucket}` }
    } catch (err) {
      return { ok: false, message: (err as Error).message }
    }
  }
}
