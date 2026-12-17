import { win32 } from "node:path";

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
