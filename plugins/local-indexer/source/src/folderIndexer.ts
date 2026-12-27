/**
 * FolderAutoIndexer performs the initial folder scan and keeps watching for
 * file changes afterwards.
 */

import { access, lstat, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { watch, type FSWatcher } from "chokidar";
import type {
  FolderAutoIndexerOptions,
  FolderAutoIndexerResult,
  FolderIndexerEntry,
  FolderProgressCounters,
  ScanProgressSnapshot,
} from "./types.js";
import {
  getIndexModeForPath,
  isImageFilePath,
  isIndexableFilePath,
  TEMP_FILE_PREFIXES,
} from "./indexingFiles.js";
import { SKIP_DIR_NAMES } from "./skipDirs.js";
import { errorLogFields, isTransientIndexFailure, WorkerIndexFailure } from "./workerClient.js";

/** Simple ReDoS heuristic: detect nested quantifiers like (...+)+ or (...*)*. */
const NESTED_QUANTIFIER_RE = /\([^)]*[+*][^)]*\)[+*]/;
const MAX_PATTERN_SOURCE_LEN = 200;
const DEFAULT_DEBOUNCE_MS = 300;
const ACCESS_BATCH_SIZE = 8;
const DEFAULT_IGNORED: Array<string | RegExp> = [/(^|[\/])\../];

function sanitizeIgnoredPatterns(
  patterns: ReadonlyArray<string | RegExp>,
): Array<string | RegExp> {
  const safe: Array<string | RegExp> = [];
  for (const pattern of patterns) {
    if (typeof pattern === "string") {
      safe.push(pattern);
      continue;
    }
    if (pattern.source.length > MAX_PATTERN_SOURCE_LEN) {
      console.warn(
        `[FolderAutoIndexer] ignored pattern dropped (source length ${pattern.source.length} > ${MAX_PATTERN_SOURCE_LEN}): ${pattern}`,
      );
      continue;
    }
    if (NESTED_QUANTIFIER_RE.test(pattern.source)) {
      console.warn(
        `[FolderAutoIndexer] ignored pattern dropped (nested quantifier, potential ReDoS): ${pattern}`,
      );
      continue;
    }
    safe.push(pattern);
  }
  return safe;
}

function cloneProgress(snapshot: ScanProgressSnapshot): ScanProgressSnapshot {
  const copy: ScanProgressSnapshot = { ...snapshot };
  if (snapshot.byFolder) {
    const folders: Record<string, FolderProgressCounters> = {};
    for (const [folder, counters] of Object.entries(snapshot.byFolder)) {
      folders[folder] = { ...counters };
    }
    copy.byFolder = folders;
  }
  return copy;
}

/** Match ``filePath`` against a list of registered folder roots and return
 *  the owning folder, or undefined if none. Windows paths are compared
 *  case-insensitively because NTFS is case-insensitive in practice; on
 *  POSIX the comparison is exact. The boundary check uses ``sep`` so a
 *  folder like ``C:\\a`` does not falsely match ``C:\\abc\\file``. */
function findOwningFolder(filePath: string, folders: readonly string[]): string | undefined {
  const isWin = process.platform === "win32";
  const norm = isWin ? filePath.toLowerCase() : filePath;
  for (const folder of folders) {
    const fn = isWin ? folder.toLowerCase() : folder;
    if (norm === fn) return folder;
    const boundary = fn.endsWith(sep) ? fn : fn + sep;
    if (norm.startsWith(boundary)) return folder;
  }
  return undefined;
}

function createIdleProgress(message = "Ready"): ScanProgressSnapshot {
  return {
    status: "idle",
    total: 0,
    processed: 0,
    indexed: 0,
    failed: 0,
    message,
  };
}

export class FolderAutoIndexer {
  private readonly client: FolderAutoIndexerOptions["client"];
  private readonly folders: string[];
  private readonly resolveScanPath: FolderAutoIndexerOptions["resolveScanPath"];
  private readonly readRefusal: FolderAutoIndexerOptions["readRefusal"];
  private readonly extensions: Set<string> | null; // null = use global defaults
  private readonly mtimeByPath = new Map<string, number>();
  private readonly docIdByPath = new Map<string, string>();
  private readonly ignored: Array<string | RegExp>;
  private readonly followSymlinks: boolean;
  private readonly usePolling: boolean;
  private readonly debounceMs: number;
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  // Mutable so the host UI toggle can flip it without rebuilding the
  // indexer. Read on every walk / file event to decide whether image
  // extensions are scanned.
  private imageEmbeddingEnabled: boolean;
  private watcher: FSWatcher | null = null;
  private watcherPromise: Promise<void> | null = null;
  private startPromise: Promise<void> | null = null;
  private scanPromise: Promise<FolderAutoIndexerResult> | null = null;
  private scanProgress: ScanProgressSnapshot = createIdleProgress();
  private scanCancelRequested = false;
  private scansEnded = false;
  onFileIndexed?: (filePath: string, docId: string) => void | Promise<void>;
  onFileRemoved?: (filePath: string, docId: string) => void | Promise<void>;
  onFileFailed?: (filePath: string, docId?: string, error?: string) => void | Promise<void>;
  onScanProgress?: (snapshot: ScanProgressSnapshot) => void;

  constructor(options: FolderAutoIndexerOptions) {
    this.client = options.client;
    this.folders = options.folders.map((folder) => resolve(folder));
    this.resolveScanPath = options.resolveScanPath;
    this.readRefusal = options.readRefusal;
    this.extensions = options.extensions ? new Set(options.extensions.map((e) => e.toLowerCase())) : null;
    this.ignored = [...DEFAULT_IGNORED, ...sanitizeIgnoredPatterns(options.ignored ?? [])];
    this.followSymlinks = options.followSymlinks ?? false;
    this.usePolling = options.usePolling ?? false;
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.imageEmbeddingEnabled = options.imageEmbeddingEnabled === true;
    this.onScanProgress = options.onScanProgress;
    this.onFileFailed = options.onFileFailed;
  }

  /** Flip the image-embedding toggle at runtime. Subsequent scans /
   * file events observe the new state; in-flight indexing calls keep
   * their original behaviour. */
  setImageEmbeddingEnabled(enabled: boolean): void {
    this.imageEmbeddingEnabled = enabled === true;
  }

  /** When image captioning is re-enabled, force standalone image files to be
   * considered "due" again even if their mtimes did not change while the
   * toggle was off. Keep docId mappings so a subsequent re-index can upsert
   * rather than looking like an unrelated unlink. */
  invalidateImageEntries(): number {
    let invalidated = 0;
    for (const filePath of this.mtimeByPath.keys()) {
      if (!isImageFilePath(filePath)) continue;
      this.mtimeByPath.delete(filePath);
      invalidated += 1;
    }
    return invalidated;
  }

  /**
   * IndexState 기반으로 mtime 캐시를 채운다.
   * IndexState는 Node.js stat.mtimeMs 기준이므로 항상 정확하다.
   * 기존 값을 덮어쓴다(IndexState가 최고 우선순위).
   */
  prePopulateCacheFromState(state: Map<string, { docId: string; mtimeMs: number }>): void {
    for (const [filePath, entry] of state) {
      this.mtimeByPath.set(filePath, entry.mtimeMs);
      this.docIdByPath.set(filePath, entry.docId);
    }
  }

  /**
   * DB docs로 캐시를 보충한다 (IndexState에 없는 경로만).
   * DB mtime 단위(초 vs ms)가 불확실하므로 IndexState가 있는 경로는 건드리지 않는다.
   */
  prePopulateCache(docs: Array<{ path?: string | null; mtime_ms?: number; doc_id?: string; status?: string }>): void {
    for (const doc of docs) {
      if (!doc.path) continue;
      // A failed (or still pending) row records the attempt, not a result:
      // seeding its mtime would make every later scan skip the file, so a
      // failure that may pass would never be retried.
      if (doc.status !== undefined && doc.status !== "indexed") continue;
      const absPath = resolve(doc.path);
      // IndexState가 이미 채운 경로는 건드리지 않음
      if (!this.mtimeByPath.has(absPath)) {
        // null/0/음수 mtime은 신뢰할 수 없으므로 저장하지 않음
        if (doc.mtime_ms != null && doc.mtime_ms > 0) {
          this.mtimeByPath.set(absPath, doc.mtime_ms);
        }
      }
      if (doc.doc_id && !this.docIdByPath.has(absPath)) {
        this.docIdByPath.set(absPath, doc.doc_id);
      }
    }
  }

  getScanProgress(): ScanProgressSnapshot {
    return cloneProgress(this.scanProgress);
  }

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;

    const run = async () => {
      try {
        await this.scanOnce();
        await this.ensureWatching();
      } catch (err) {
        this.startPromise = null;
        throw err;
      }
    };

    this.startPromise = run();
    return this.startPromise;
  }

  async ensureWatching(): Promise<void> {
    if (this.watcher) return;
    if (this.watcherPromise) return this.watcherPromise;

    const run = async () => {
      try {
        this.watcher = watch(this.folders, {
          ignored: this.ignored,
          persistent: true,
          ignoreInitial: true,
          followSymlinks: this.followSymlinks,
          usePolling: this.usePolling,
          awaitWriteFinish: { stabilityThreshold: 500, pollInterval: 100 },
        });

        this.watcher.on("add", (filePath) => this.scheduleFileEvent(filePath));
        this.watcher.on("change", (filePath) => this.scheduleFileEvent(filePath));
        this.watcher.on("unlink", (filePath) => {
          const pending = this.debounceTimers.get(filePath);
          if (pending) {
            clearTimeout(pending);
            this.debounceTimers.delete(filePath);
          }
          void this.handleUnlinkEvent(filePath);
        });
        this.watcher.on("error", (err) => {
          console.warn("[FolderAutoIndexer] watcher error:", errorLogFields(err));
        });
      } catch (err) {
        this.watcher = null;
        this.watcherPromise = null;
        throw err;
      }
    };

    this.watcherPromise = run();
    await this.watcherPromise;
    this.watcherPromise = null;
  }

  cancelScan(): boolean {
    if (!this.scanPromise || this.scanProgress.status !== "running" || this.scanCancelRequested) {
      return false;
    }
    this.scanCancelRequested = true;
    this.emitScanProgress({
      ...this.scanProgress,
      message: "스캔 중단 요청 중...",
    });
    return true;
  }

  /**
   * The plugin is stopping: a running scan ends at its next step and no scan
   * runs afterwards. A file cut off here is not a failed file; the next start
   * indexes it.
   */
  endScans(): void {
    this.scansEnded = true;
  }

  async stop(): Promise<void> {
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();

    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        // Ignore start failures during shutdown.
      }
    }

    if (this.scanPromise) {
      try {
        await this.scanPromise;
      } catch {
        // Ignore scan failures during shutdown.
      }
    }

    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
    this.watcherPromise = null;
    this.startPromise = null;
  }

  async scanOnce(foldersOverride?: string[]): Promise<FolderAutoIndexerResult> {
    if (this.scanPromise) return this.scanPromise;

    const run = async () => {
      let files: string[] = [];
      let processed = 0;
      let indexed = 0;
      let failed = 0;
      let failedTransient = 0;
      const failures: Array<{ path: string; retryable: boolean; failureKind?: string }> = [];
      let walked = 0;
      let walkedByFolder: Record<string, number> = {};
      let unreadableFolders: string[] = [];
      let lastError: string | undefined;
      let canceled = false;

      this.scanCancelRequested = false;

      // Per-folder progress is tracked alongside the global counters so the
      // UI can move finished folders into the "complete" group mid-scan.
      // ``byFolder`` is mutated in place each iteration; ``cloneProgress``
      // deep-copies it on every emit so consumers never share the live map.
      const targetFolders = foldersOverride ?? this.folders;
      const byFolder: Record<string, FolderProgressCounters> = {};
      for (const folder of targetFolders) {
        byFolder[folder] = { total: 0, processed: 0, indexed: 0, failed: 0 };
      }
      const folderByFile = new Map<string, string>();

      this.emitScanProgress({
        status: "running",
        total: 0,
        processed: 0,
        indexed: 0,
        failed: 0,
        currentPath: undefined,
        message: "처리 완료 0 / 0",
        byFolder,
      });

      try {
        const { readdir } = await import("node:fs/promises");
        const collected = await this.collectSupportedFiles(readdir, foldersOverride);
        const allFiles = collected.files;
        walked = collected.walked;
        walkedByFolder = collected.walkedByFolder;
        unreadableFolders = collected.unreadable;

        // Pre-filter: 이미 캐시에 있고 mtime이 동일한(up-to-date) 파일은 제외.
        // total이 실제로 처리해야 할 파일 수만 반영되도록 한다.
        for (const filePath of allFiles) {
          if (this.scansEnded) break;
          const knownMtime = this.mtimeByPath.get(filePath);
          if (knownMtime === undefined) {
            files.push(filePath); // 새 파일
            continue;
          }
          try {
            const probePath = this.resolveScanPath ? await this.resolveScanPath(filePath) : filePath;
            if (probePath === undefined) continue;
            const { mtimeMs } = await stat(probePath);
            if (Math.floor(knownMtime) < Math.floor(mtimeMs)) {
              files.push(filePath); // stale — 재인덱싱 필요
            }
            // else: up-to-date → skip
          } catch (err) {
            const refusal = this.readRefusal?.(err);
            if (refusal) throw refusal;
            // stat 실패 → skip
          }
        }
        // Partition this cycle's work by owning folder so per-folder totals
        // reflect the actually-due work (skipping up-to-date files).
        for (const filePath of files) {
          const owner = findOwningFolder(filePath, targetFolders);
          if (!owner) continue;
          folderByFile.set(filePath, owner);
          if (!byFolder[owner]) {
            byFolder[owner] = { total: 0, processed: 0, indexed: 0, failed: 0 };
          }
          byFolder[owner].total += 1;
        }

        this.emitScanProgress({
          status: "running",
          total: files.length,
          processed: 0,
          indexed: 0,
          failed: 0,
          currentPath: undefined,
          message: `처리 완료 0 / ${files.length}`,
          byFolder,
        });

        // Ended during the walk, which is then incomplete.
        if (this.scansEnded) canceled = true;
        for (const filePath of files) {
          if (this.scanCancelRequested || this.scansEnded) {
            canceled = true;
            break;
          }

          const owner = folderByFile.get(filePath);
          const counters = owner ? byFolder[owner] : undefined;

          this.emitScanProgress({
            status: "running",
            total: files.length,
            processed,
            indexed,
            failed,
            currentPath: filePath,
            message: `처리 완료 ${processed} / ${files.length}`,
            byFolder,
          });

          try {
            const didIndex = await this.indexIfChanged(filePath);
            if (didIndex) {
              indexed += 1;
              if (counters) counters.indexed += 1;
              const docId = this.docIdByPath.get(filePath);
              if (docId && this.onFileIndexed) {
                try {
                  const cbResult = this.onFileIndexed(filePath, docId);
                  if (cbResult instanceof Promise) await cbResult;
                } catch (cbErr) {
                  console.warn("[FolderAutoIndexer] onFileIndexed callback failed:", errorLogFields(cbErr));
                }
              }
            }
          } catch (err) {
            if (this.scansEnded) {
              canceled = true;
              break;
            }
            const refusal = this.readRefusal?.(err);
            if (refusal) throw refusal;
            failed += 1;
            const retryable = isTransientIndexFailure(err);
            if (retryable) failedTransient += 1;
            const failureKind = err instanceof WorkerIndexFailure ? err.failureKind : undefined;
            failures.push(failureKind === undefined ? { path: filePath, retryable } : { path: filePath, retryable, failureKind });
            if (counters) counters.failed += 1;
            lastError = (err as Error).message;
            // Capture docId before clearing maps so the callback can remove the DB record too.
            const failedDocId = this.docIdByPath.get(filePath);
            // Remove stale state so the file shows as pending in folder summary,
            // not falsely "indexed" from a previous successful (but empty) run.
            this.mtimeByPath.delete(filePath);
            this.docIdByPath.delete(filePath);
            if (this.onFileFailed) {
              try {
                const cbResult = this.onFileFailed(filePath, failedDocId, (err as Error).message);
                if (cbResult instanceof Promise) await cbResult;
              } catch (cbErr) {
                console.warn("[FolderAutoIndexer] onFileFailed callback failed:", errorLogFields(cbErr));
              }
            }
          } finally {
            processed += 1;
            if (counters) counters.processed += 1;
            this.emitScanProgress({
              status: "running",
              total: files.length,
              processed,
              indexed,
              failed,
              currentPath: undefined,
              message: this.scanCancelRequested
                ? "스캔 중단 요청 중..."
                : `처리 완료 ${processed} / ${files.length}`,
              byFolder,
            });
          }

          if (this.scanCancelRequested || this.scansEnded) {
            canceled = true;
            break;
          }
        }

        const stalePaths: string[] = [];
        // Only overlap plain access() calls. Held-root checks can involve the
        // worker, and removals and notifications must stay in original order.
        const batch: string[] = [];
        const checkBatch = async () => {
          const stale = await Promise.all(batch.map((path) => this.isStalePath(path)));
          stalePaths.push(...batch.filter((_, index) => stale[index]));
          batch.length = 0;
        };
        for (const filePath of this.docIdByPath.keys()) {
          if (this.scansEnded) break;
          if (this.resolveScanPath) {
            if (await this.isStalePath(filePath)) stalePaths.push(filePath);
          } else {
            batch.push(filePath);
            if (batch.length === ACCESS_BATCH_SIZE) await checkBatch();
          }
        }
        if (batch.length && !this.scansEnded) await checkBatch();
        for (const filePath of stalePaths) {
          if (this.scansEnded) break;
          const docId = this.docIdByPath.get(filePath);
          if (docId && this.client.removeDocument) {
            try {
              await this.client.removeDocument(docId);
            } catch (err) {
              console.warn("[FolderAutoIndexer] scanOnce prune removeDocument failed:", errorLogFields(err));
              continue;
            }
          }
          this.docIdByPath.delete(filePath);
          this.mtimeByPath.delete(filePath);
          if (docId && this.onFileRemoved) {
            try {
              const cbResult = this.onFileRemoved(filePath, docId);
              if (cbResult instanceof Promise) await cbResult;
            } catch (cbErr) {
              console.warn("[FolderAutoIndexer] onFileRemoved callback failed (scanOnce):", errorLogFields(cbErr));
            }
          }
        }

        const result = {
          scanned: files.length,
          indexed,
          failed,
          failedTransient,
          failures,
          walked,
          walkedByFolder,
          unreadableFolders,
          totalIndexed: this.docIdByPath.size,
          canceled,
        } satisfies FolderAutoIndexerResult;

        if (canceled) {
          this.emitScanProgress({
            status: "canceled",
            total: files.length,
            processed,
            indexed,
            failed,
            currentPath: undefined,
            message: `스캔 중단됨. 처리 완료 ${processed} / ${files.length}`,
            byFolder,
          });
        } else if (failed > 0) {
          // Top scan status: keep it generic so the raw per-file error message
          // (e.g. "indexDocument: 인덱싱 실패 (path): empty content") doesn't
          // crowd the UI status line. Per-file failure detail is surfaced
          // through `onFileFailed` → `index.warning` 이벤트 → UI 경고 배너.
          this.emitScanProgress({
            status: "failed",
            total: files.length,
            processed,
            indexed,
            failed,
            currentPath: undefined,
            message: `${failed}개 파일 인덱싱 실패. 상세 사유는 '인덱싱 경고' 배너에서 확인하세요.`,
            byFolder,
          });
        } else {
          this.emitScanProgress({
            status: "done",
            total: files.length,
            processed,
            indexed,
            failed: 0,
            currentPath: undefined,
            message: "스캔 완료",
            byFolder,
          });
        }

        return result;
      } catch (err) {
        // Outer catch covers fatal errors (worker died, fs walker crashed,
        // etc.) which are scan-level not file-level. Keep the raw error here
        // because there is no per-file warning to fall back to.
        const message = (err as Error).message;
        this.emitScanProgress({
          status: "failed",
          total: files.length,
          processed,
          indexed,
          failed: Math.max(failed, 1),
          currentPath: undefined,
          message: `스캔 실패: ${message}`,
          byFolder,
        });
        throw err;
      } finally {
        this.scanCancelRequested = false;
        this.scanPromise = null;
      }
    };

    this.scanPromise = run();
    return this.scanPromise;
  }

  getIndexedEntries(): FolderIndexerEntry[] {
    return [...this.docIdByPath.entries()].map(([filePath, docId]) => ({
      filePath,
      docId,
      mtimeMs: this.mtimeByPath.get(filePath) ?? 0,
    }));
  }

  private emitScanProgress(snapshot: ScanProgressSnapshot): void {
    this.scanProgress = cloneProgress(snapshot);
    this.onScanProgress?.(this.getScanProgress());
  }

  /** Trailing-edge debounce: collapse rapid add/change events into one index call. */
  private scheduleFileEvent(filePath: string): void {
    if (this.debounceMs <= 0) {
      void this.handleFileEvent(filePath);
      return;
    }
    const existing = this.debounceTimers.get(filePath);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.debounceTimers.delete(filePath);
      void this.handleFileEvent(filePath);
    }, this.debounceMs);
    this.debounceTimers.set(filePath, timer);
  }

  private async isWithinConfiguredRoots(filePath: string): Promise<boolean> {
    let real: string;
    try {
      real = await realpath(filePath);
    } catch {
      // realpath failed: file doesn't exist or is a broken symlink.
      // Reject broken symlinks to prevent TOCTOU — the unresolved target
      // could point outside roots once the target is created.
      try {
        const lst = await lstat(filePath);
        if (lst.isSymbolicLink()) return false;
      } catch {
        // lstat also failed — file truly doesn't exist, use lexical path.
      }
      real = resolve(filePath);
    }
    for (const root of this.folders) {
      let realRoot: string;
      try {
        realRoot = await realpath(root);
      } catch {
        realRoot = root;
      }
      const rel = relative(realRoot, real);
      if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))) {
        return true;
      }
    }
    return false;
  }

  private async handleUnlinkEvent(filePath: string): Promise<void> {
    const shouldRemove = this.resolveScanPath
      ? await this.isStalePath(filePath)
      : await this.isWithinConfiguredRoots(filePath);
    if (!shouldRemove) {
      console.warn("[FolderAutoIndexer] unlink event outside configured roots dropped");
      return;
    }
    const docId = this.docIdByPath.get(filePath);

    if (docId && this.client.removeDocument) {
      try {
        await this.client.removeDocument(docId);
      } catch (err) {
        console.warn("[FolderAutoIndexer] removeDocument failed:", errorLogFields(err));
        return;
      }
    }

    this.docIdByPath.delete(filePath);
    this.mtimeByPath.delete(filePath);
    if (docId && this.onFileRemoved) {
      try {
        const cbResult = this.onFileRemoved(filePath, docId);
        if (cbResult instanceof Promise) await cbResult;
      } catch (cbErr) {
        console.warn("[FolderAutoIndexer] onFileRemoved callback failed (unlink):", errorLogFields(cbErr));
      }
    }
  }

  private async handleFileEvent(filePath: string): Promise<void> {
    if (!this.isSupportedFile(filePath)) return;
    if (!this.resolveScanPath && !(await this.isWithinConfiguredRoots(filePath))) {
      console.warn("[FolderAutoIndexer] file event outside configured roots dropped");
      return;
    }

    try {
      const indexed = await this.indexIfChanged(filePath);
      if (indexed) {
        const docId = this.docIdByPath.get(filePath);
        if (docId && this.onFileIndexed) {
          try {
            const cbResult = this.onFileIndexed(filePath, docId);
            if (cbResult instanceof Promise) await cbResult;
          } catch (cbErr) {
            console.warn("[FolderAutoIndexer] onFileIndexed callback failed (watcher):", errorLogFields(cbErr));
          }
        }
      }
    } catch {
      // transient FS errors during watcher events are expected; suppress debug noise
    }
  }

  private async indexIfChanged(filePath: string): Promise<boolean> {
    let metadata: Awaited<ReturnType<typeof stat>>;
    try {
      const probePath = this.resolveScanPath ? await this.resolveScanPath(filePath) : filePath;
      if (probePath === undefined) return false;
      metadata = await stat(probePath);
    } catch (err) {
      const refusal = this.readRefusal?.(err);
      if (refusal) throw refusal;
      return false;
    }
    const currentMtime = metadata.mtimeMs;
    const knownMtime = this.mtimeByPath.get(filePath);
    if (knownMtime !== undefined && knownMtime >= currentMtime) return false;

    const mode =
      getIndexModeForPath(filePath, { includeImages: this.imageEmbeddingEnabled }) ?? "auto";

    const docId = await this.client.indexDocument(filePath, mode);
    this.mtimeByPath.set(filePath, currentMtime);
    this.docIdByPath.set(filePath, docId);
    return true;
  }

  private async isStalePath(filePath: string): Promise<boolean> {
    try {
      const probePath = this.resolveScanPath ? await this.resolveScanPath(filePath) : filePath;
      if (probePath !== undefined) await access(probePath);
      return false;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return !this.resolveScanPath || code === "ENOENT" || code === "ENOTDIR";
    }
  }

  /**
   * Whether a scan of `folder` would hand `filePath` to the worker under the
   * current settings: the walk does not skip a directory on the way to it,
   * and its type is one the indexer takes (images only with image embedding
   * on). Says nothing about whether the file exists.
   */
  wouldIndex(filePath: string, folder: string): boolean {
    const rel = relative(resolve(folder), resolve(filePath));
    if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
    const dirs = rel.split(sep).slice(0, -1);
    if (dirs.some((name) => SKIP_DIR_NAMES.has(name))) return false;
    return this.isSupportedFile(resolve(filePath));
  }

  private isSupportedFile(filePath: string): boolean {
    const name = basename(filePath);
    if (TEMP_FILE_PREFIXES.some((p) => name.startsWith(p))) return false;
    if (this.extensions !== null) {
      return this.extensions.has(extname(filePath).toLowerCase());
    }
    return isIndexableFilePath(filePath, { includeImages: this.imageEmbeddingEnabled });
  }

  /**
   * Walk the folders. `walked` counts every file seen before the supported-type
   * filter; `unreadable` lists each directory whose listing failed, so a scan
   * over an unmounted volume or a folder the OS refuses is not mistaken for an
   * empty one.
   */
  private async collectSupportedFiles(
    readdir: typeof import("node:fs/promises").readdir,
    foldersOverride?: string[],
  ): Promise<{ files: string[]; walked: number; walkedByFolder: Record<string, number>; unreadable: string[] }> {
    const folders = foldersOverride ?? this.folders;
    const unreadable: string[] = [];
    const allFiles = await Promise.all(folders.map((folder) => this.walkDir(folder, readdir, unreadable)));
    const walkedByFolder: Record<string, number> = {};
    folders.forEach((folder, i) => {
      walkedByFolder[folder] = (walkedByFolder[folder] ?? 0) + (allFiles[i]?.length ?? 0);
    });
    const walkedFiles = [...new Set(allFiles.flat())];
    return {
      files: walkedFiles.filter((filePath) => this.isSupportedFile(filePath)),
      walked: walkedFiles.length,
      walkedByFolder,
      unreadable,
    };
  }

  private async walkDir(
    dirPath: string,
    readdir: typeof import("node:fs/promises").readdir,
    unreadable: string[],
  ): Promise<string[]> {
    if (this.scansEnded) return [];
    try {
      const probePath = this.resolveScanPath ? await this.resolveScanPath(dirPath) : dirPath;
      if (probePath === undefined) return [];
      const entries = await readdir(probePath, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        if (entry.isDirectory() && SKIP_DIR_NAMES.has(entry.name)) {
          continue;
        }
        const fullPath = resolve(dirPath, entry.name);
        if (entry.isDirectory()) {
          files.push(...(await this.walkDir(fullPath, readdir, unreadable)));
        } else if (entry.isFile()) {
          files.push(fullPath);
        }
      }
      return files;
    } catch (err) {
      const refusal = this.readRefusal?.(err);
      if (refusal) throw refusal;
      console.warn("[FolderAutoIndexer] walkDir: readdir failed:", errorLogFields(err));
      unreadable.push(dirPath);
      return [];
    }
  }
}
