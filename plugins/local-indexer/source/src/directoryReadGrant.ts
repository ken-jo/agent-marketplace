import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, relative, sep, win32 } from "node:path";

const refusalCodes = [
  "plugin-read-root-unapproved",
  "plugin-read-root-not-fixed",
  "plugin-read-root-reparse",
  "plugin-read-root-changed",
  "plugin-read-root-protected",
  "plugin-read-root-unverified",
  "plugin-read-root-revocation-pending",
] as const;

type RefusalCode = (typeof refusalCodes)[number];

export class DirectoryReadRefusal extends Error {
  constructor(readonly code: RefusalCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DirectoryReadRefusal";
  }
}

export function directoryReadRefusalCode(error: unknown): RefusalCode | undefined {
  if (!error || typeof error !== "object") return undefined;
  const { code, detail } = error as { code?: unknown; detail?: { reason?: unknown } };
  const reason = code === "plugin-directory-read-refused" ? detail?.reason : code;
  return refusalCodes.find((refusal) => refusal === reason);
}

export function isApprovedDirectoryRead(
  roots: readonly string[] | null,
  path: string,
  selection: "folder" | "contained" = "folder",
): boolean {
  if (roots === null) return true;
  if (!win32.isAbsolute(path)) return false;
  return roots.some((root) => {
    const segment = win32.relative(root, path);
    return segment === "" || (selection === "contained"
      && segment !== ".." && !segment.startsWith(`..${win32.sep}`)
      && !win32.isAbsolute(segment));
  });
}

export function isWithinResolvedRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function isApprovedScanPath(roots: readonly string[] | null, path: string): boolean {
  if (roots === null) return true;
  return isAbsolute(path) && normalize(path) === path
    && roots.some((root) => isWithinResolvedRoot(path, normalize(root)));
}

export async function resolveApprovedDrop(
  path: string,
  roots: readonly string[],
  message: string,
  isReparsePoint?: (path: string) => Promise<boolean>,
) {
  const refuse = (code: RefusalCode): never => { throw new DirectoryReadRefusal(code, message); };
  // Relative paths locate candidate roots. Authorization uses exact canonical
  // names below, since Windows path.relative can fold case on sensitive volumes.
  const candidates = roots.flatMap((root) => {
    const suffix = relative(root, path);
    if (isAbsolute(suffix) || suffix === ".." || suffix.startsWith(".." + sep)) return [];
    return [{ root, components: suffix ? suffix.split(sep) : [] }];
  }).sort((a, b) => a.components.length - b.components.length);
  for (const { root, components } of candidates) {
    if (await isReparsePoint?.(root)) return refuse("plugin-read-root-reparse");
    let requestedRoot = path;
    for (const _component of components) requestedRoot = dirname(requestedRoot);
    let metadata = await lstat(requestedRoot);
    if (metadata.isSymbolicLink()) return refuse("plugin-read-root-reparse");
    const canonicalRoot = await realpath(root);
    let resolved = await realpath(requestedRoot);
    if (resolved !== canonicalRoot) continue;

    for (const component of components) {
      if (!metadata.isDirectory()) return refuse("plugin-read-root-unapproved");
      const next = join(resolved, component);
      if (await isReparsePoint?.(next)) return refuse("plugin-read-root-reparse");
      metadata = await lstat(next);
      if (metadata.isSymbolicLink()) return refuse("plugin-read-root-reparse");
      const canonical = await realpath(next);
      if (dirname(canonical) !== resolved) return refuse("plugin-read-root-reparse");
      resolved = canonical;
    }
    if (metadata.isDirectory() && resolved !== canonicalRoot) {
      return refuse("plugin-read-root-unapproved");
    }
    if (!isWithinResolvedRoot(resolved, canonicalRoot)) return refuse("plugin-read-root-unapproved");
    return { path: resolved, metadata };
  }
  return refuse("plugin-read-root-unapproved");
}
