/**
 * What an extension's pages ask Ave for, held to `uiResources[].hostCapabilities`.
 *
 * Ave answers a page only for the capabilities its resource declares; without
 * a declaration every request fails with "Method not found". The page of
 * `ui://<plugin>/<page>` is the one file in src/ui that no other file there
 * loads and whose name has <page> as a word: indexer-control.html serves
 * ui://local-indexer/control. Its requests are the MCP Apps SDK calls and
 * protocol methods in it and in every file it loads by a relative path. A file
 * loaded through a path alias or a computed name is not followed.
 */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { compareVersions } from "./repo.mjs";

/** The first Ave whose manifest schema has hostCapabilities; an older one rejects the manifest. */
export const HOST_CAPABILITIES_RELEASE_VERSION = "0.16.0";

/** [SDK method, protocol method, capability]; null when Ave answers it for no page. */
const REQUESTS = [
  ["callServerTool", "tools/call", "serverTools"],
  ["readServerResource", "resources/read", "serverResources"],
  ["sendMessage", "ui/message", "message"],
  ["updateModelContext", "ui/update-model-context", "updateModelContext"],
  ["downloadFile", "ui/download-file", "downloadFile"],
  ["openLink", "ui/open-link", "openLinks"],
  ["listServerResources", "resources/list", null],
  ["createSamplingMessage", "sampling/createMessage", null],
].map(([call, method, capability]) => ({
  call, capability, pattern: new RegExp([
    // Pages have functions of their own called sendMessage or openLink, so only this name counts anywhere.
    call === "callServerTool" ? `\\b${call}\\b` : `\\.\\s*${call}\\b`,
    `\\{[^{}]*\\b${call}\\b[^{}]*\\}\\s*=(?![=>])`,
    `["'\`]${method}["'\`]`,
  ].join("|"), "u"),
}));

const SOURCE = /\.(?:html|[cm]?[jt]sx?)$/u;

const EXTENSIONS = ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs", "d.ts"];
const IMPORT = /\b(?:from|import)\s*\(?\s*(["'`])(\.{1,2}(?:\/[^"'`\n$]*)?)\1/gu;
const SCRIPT = /<script\b[^>]*?\ssrc\s*=\s*["']?([^"'\s>]+)/giu;

/** The file a relative specifier names: as written, a .js name for a .ts source, without extension, or a folder's index. */
function locate(from, specifier) {
  const target = resolve(dirname(from), specifier.replace(/[?#].*$/u, ""));
  return [
    target,
    target.replace(/\.([cm]?)js(x?)$/u, ".$1ts$2"),
    target.replace(/\.js$/u, ".tsx"),
    ...EXTENSIONS.map((extension) => `${target}.${extension}`),
    ...EXTENSIONS.map((extension) => join(target, `index.${extension}`)),
  ].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
}

/** What `path` loads by a relative path: the source files, and the specifiers that name no file. */
function loads(path) {
  const text = readFileSync(path, "utf8");
  const specifiers = [...text.matchAll(IMPORT)].map(([, , specifier]) => specifier);
  if (path.endsWith(".html")) {
    specifiers.push(...[...text.matchAll(SCRIPT)].map(([, src]) => src).filter((src) => !/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(src)));
  }
  const files = [];
  const missing = [];
  for (const specifier of specifiers) {
    const file = locate(path, specifier);
    if (file === undefined) missing.push(specifier);
    else if (SOURCE.test(file) && file !== path) files.push(file);
  }
  return { files, missing };
}

function withLoaded(page) {
  const files = new Set([page]);
  for (const file of files) for (const loaded of loads(file).files) files.add(loaded);
  return [...files];
}

/** How the pages in `source` (an extension's source directory) differ from `ave`, its manifest extension. */
export function pageCapabilityProblems(source, ave) {
  const resources = ave.uiResources ?? [];
  if (resources.length === 0) return [];
  const problems = [];
  const dir = resolve(source, "src/ui");
  const files = existsSync(dir)
    ? readdirSync(dir, { recursive: true }).filter((name) => SOURCE.test(name)).map((name) => join(dir, name))
    : [];
  const loaded = new Set(files.flatMap((file) => loads(file).files));
  const pages = files.filter((file) => !loaded.has(file));
  for (const { uri, hostCapabilities = [] } of resources) {
    const name = uri.split("/").pop();
    const matches = pages.filter((file) => basename(file).replace(SOURCE, "").split(/[-_.]/u).includes(name));
    if (matches.length !== 1) {
      problems.push(`${uri}: ${matches.length} pages in src/ui are named after "${name}"; exactly one must be, so that its requests can be checked`);
      continue;
    }
    const parts = withLoaded(matches[0]);
    for (const file of parts) {
      for (const specifier of loads(file).missing) {
        problems.push(`${uri}: ${relative(resolve(source), file).replaceAll("\\", "/")} loads "${specifier}", which names no file, so its requests cannot be checked`);
      }
    }
    const text = parts.map((file) => readFileSync(file, "utf8")).join("\n");
    const asked = REQUESTS.filter(({ pattern }) => pattern.test(text));
    for (const { call, capability } of asked) {
      if (capability === null) problems.push(`${uri}: the page uses ${call}, which Ave answers for no page`);
      else if (!hostCapabilities.includes(capability)) problems.push(`${uri}: the page uses ${call}; add "${capability}" to its hostCapabilities`);
    }
    for (const capability of hostCapabilities) {
      if (!asked.some((request) => request.capability === capability)) problems.push(`${uri}: hostCapabilities lists "${capability}", which the page never uses`);
    }
  }
  const floor = ave.requires?.minAppVersion;
  if (resources.some((resource) => resource.hostCapabilities !== undefined) && typeof floor === "string"
    && compareVersions(floor, HOST_CAPABILITIES_RELEASE_VERSION) < 0) {
    problems.push(`hostCapabilities requires minAppVersion ${HOST_CAPABILITIES_RELEASE_VERSION} or later`);
  }
  return problems;
}
