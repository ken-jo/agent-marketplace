/** Every extension page's requests against its hostCapabilities (tools/page-capabilities.mjs). */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { pageCapabilityProblems } from "../page-capabilities.mjs";

const PLUGINS = resolve(fileURLToPath(new URL("../../plugins", import.meta.url)));
const scratch = [];
after(() => scratch.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

/** An extension source with `files` in src/ui. */
function source(files) {
  const root = mkdtempSync(join(tmpdir(), "page-capabilities-"));
  scratch.push(root);
  for (const [name, text] of Object.entries(files)) {
    const path = join(root, "src/ui", name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
  return root;
}

function manifest(hostCapabilities, minAppVersion = "0.16.0") {
  return { requires: { minAppVersion }, uiResources: [{ uri: "ui://alpha/panel", ...(hostCapabilities ? { hostCapabilities } : {}) }] };
}

describe("published extension pages", () => {
  const extensions = readdirSync(PLUGINS).map((name) => {
    const dir = join(PLUGINS, name, "source");
    return { name, dir, ave: JSON.parse(readFileSync(join(dir, "plugin.json"), "utf8")).extensions["ai.agent-connector.ave"] };
  }).filter(({ ave }) => ave.uiResources?.length > 0);

  for (const { name, dir, ave } of extensions) {
    it(`${name} declares exactly what its pages use`, () => {
      assert.deepEqual(pageCapabilityProblems(dir, ave), []);
    });
    ave.uiResources.forEach(({ uri, hostCapabilities = [] }, index) => {
      for (const capability of hostCapabilities) {
        it(`${uri} needs ${capability}`, () => {
          const without = structuredClone(ave);
          without.uiResources[index].hostCapabilities = hostCapabilities.filter((entry) => entry !== capability);
          const problems = pageCapabilityProblems(dir, without);
          assert.equal(problems.length, 1);
          assert.match(problems[0], new RegExp(`^${uri}: .*add "${capability}"`, "u"));
        });
      }
    });
  }
});

describe("page capability check", () => {
  it("accepts a display-only page without a declaration", () => {
    assert.deepEqual(pageCapabilityProblems(source({ "panel.ts": "app.getHostContext(); app.requestDisplayMode({ mode: 'fullscreen' });" }), manifest()), []);
  });

  it("follows the files a page loads, from HTML and through a .js name for a .ts source", () => {
    const dir = source({
      "alpha-panel.html": '<script type="module" src="./alpha-panel.js"></script>',
      "alpha-panel.ts": 'import { open } from "./parts/links.js";\nopen();',
      "parts/links.ts": "export const open = () => app.openLink({ url });",
    });
    assert.deepEqual(pageCapabilityProblems(dir, manifest(["openLinks"])), []);
    assert.match(pageCapabilityProblems(dir, manifest()).join("\n"), /uses openLink; add "openLinks"/u);
  });

  const link = "app.openLink({ url });";
  for (const [how, files] of Object.entries({
    "a folder's index file": { "panel.ts": 'import "./parts";', "parts/index.ts": link },
    "an .mts file without its extension": { "panel.ts": 'import "./link";', "link.mts": link },
    "an .mjs file without its extension": { "panel.js": 'export * from "./link";', "link.mjs": link },
    "a .jsx file without its extension": { "panel.jsx": 'const part = import("./link");', "link.jsx": link },
    "an .mjs name for an .mts source": { "panel.mts": 'import "./link.mjs";', "link.mts": link },
    "a script named without ./": { "panel.html": '<script type="module" src="main.js"></script>', "main.js": link },
    "an unquoted script name": { "panel.html": "<script src=main.js></script>", "main.ts": link },
    "an import inside the page": { "panel.html": '<script type="module">import "./main.js"</script>', "main.ts": link },
  })) {
    it(`follows ${how}`, () => {
      assert.deepEqual(pageCapabilityProblems(source(files), manifest()), ['ui://alpha/panel: the page uses openLink; add "openLinks" to its hostCapabilities']);
    });
  }

  it("reports a relative import that names no file", () => {
    for (const [files, from, specifier] of [
      [{ "panel.ts": 'import { open } from "./gone.js";' }, "panel.ts", "./gone.js"],
      [{ "panel.html": '<script src="gone.js"></script>' }, "panel.html", "gone.js"],
    ]) {
      assert.deepEqual(pageCapabilityProblems(source(files), manifest()), [`ui://alpha/panel: src/ui/${from} loads "${specifier}", which names no file, so its requests cannot be checked`]);
    }
  });

  it("leaves styles, packages and remote scripts alone", () => {
    const dir = source({
      "panel.html": '<script src="https://example.com/x.js"></script><script src="main.js"></script>',
      "main.js": 'import "./main.css"; import { App } from "@modelcontextprotocol/ext-apps";',
      "main.css": "",
    });
    assert.deepEqual(pageCapabilityProblems(dir, manifest()), []);
  });

  it("sees a request taken out of the app by destructuring", () => {
    for (const [text, capability] of [
      ["const { callServerTool } = app;", "serverTools"],
      ["function run({ callServerTool }) { return callServerTool({ name }); }", "serverTools"],
      ["const { openLink: open } = app;", "openLinks"],
    ]) {
      assert.match(pageCapabilityProblems(source({ "panel.js": text }), manifest()).join("\n"), new RegExp(`add "${capability}"`, "u"));
    }
  });

  it("takes a relative source path", () => {
    const dir = source({ "panel.html": '<script src="./panel-main.js"></script>', "panel-main.js": link });
    assert.deepEqual(pageCapabilityProblems(relative(process.cwd(), dir), manifest(["openLinks"])), []);
  });

  it("sees a request sent by its protocol method", () => {
    const dir = source({ "panel.js": 'app.request({ method: "ui/download-file", params });' });
    assert.match(pageCapabilityProblems(dir, manifest()).join("\n"), /add "downloadFile"/u);
  });

  it("refuses a capability the page never uses", () => {
    const dir = source({ "panel.js": "app.callServerTool({ name });" });
    assert.deepEqual(pageCapabilityProblems(dir, manifest(["serverTools", "message"])), ['ui://alpha/panel: hostCapabilities lists "message", which the page never uses']);
  });

  it("refuses a request no capability covers", () => {
    const dir = source({ "panel.js": "app.listServerResources();" });
    assert.match(pageCapabilityProblems(dir, manifest(["serverResources"])).join("\n"), /listServerResources, which Ave answers for no page/u);
  });

  it("refuses a page it cannot find", () => {
    for (const files of [{ "other.js": "app.callServerTool({ name });" }, { "a-panel.js": "", "b-panel.js": "" }]) {
      assert.match(pageCapabilityProblems(source(files), manifest(["serverTools"])).join("\n"), /[02] pages in src\/ui are named after "panel"/u);
    }
  });

  it("requires an Ave that accepts the declaration", () => {
    const dir = source({ "panel.js": "app.callServerTool({ name });" });
    assert.deepEqual(pageCapabilityProblems(dir, manifest(["serverTools"], "0.15.0")), ["hostCapabilities requires minAppVersion 0.16.0 or later"]);
  });
});
