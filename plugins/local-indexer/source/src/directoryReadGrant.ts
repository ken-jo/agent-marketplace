import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";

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
  return isAbsolute(path) && normalize(path) === path
    && roots.some((root) => selection === "folder" ? path === root : isWithinResolvedRoot(path, root));
}

export function isWithinResolvedRoot(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

export function isApprovedScanPath(roots: readonly string[] | null, path: string): boolean {
  return isApprovedDirectoryRead(roots, path, "contained");
}

// The caller has already checked the spelling and the parent (if any).
export async function inspectApprovedComponent(
  path: string,
  message: string,
  isReparsePoint?: (path: string) => Promise<boolean>,
) {
  const refuseReparse = () => new DirectoryReadRefusal("plugin-read-root-reparse", message);
  if (await isReparsePoint?.(path)) throw refuseReparse();
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) throw refuseReparse();
  if (await realpath(path) !== path) {
    throw new DirectoryReadRefusal("plugin-read-root-changed", message);
  }
  return metadata;
}

export async function resolveApprovedRead(
  path: string,
  roots: readonly string[],
  message: string,
  isReparsePoint?: (path: string) => Promise<boolean>,
  selection: "drop" | "folder" | "contained" = "drop",
) {
  const refuse = (code: RefusalCode): never => { throw new DirectoryReadRefusal(code, message); };
  const root = roots
    .filter((candidate) => isApprovedDirectoryRead([candidate], path, selection === "folder" ? "folder" : "contained"))
    .sort((a, b) => b.length - a.length)[0];
  if (root === undefined) return refuse("plugin-read-root-unapproved");

  let current = root;
  let metadata = await inspectApprovedComponent(current, message, isReparsePoint);
  if (path !== root) {
    const prefix = root.endsWith(sep) ? root : root + sep;
    for (const component of path.slice(prefix.length).split(sep)) {
      if (!metadata.isDirectory()) {
        throw Object.assign(new Error(`Not a directory: ${current}`), { code: "ENOTDIR" });
      }
      current = join(current, component);
      metadata = await inspectApprovedComponent(current, message, isReparsePoint);
    }
  }
  if (selection === "drop" && metadata.isDirectory() && path !== root) {
    return refuse("plugin-read-root-unapproved");
  }
  return { path, metadata };
}
