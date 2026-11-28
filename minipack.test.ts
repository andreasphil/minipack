import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  bundleExternals,
  checkPeers,
  checkSpecifier,
  defaultImport,
  importMapEntries,
  loadConfig,
  MinipackError,
  normalizeSpec,
  packageOfInput,
  rewriteVersions,
  sync,
  updateImportMap,
  type PackageJson,
  type SyncOptions,
} from "./minipack.ts";

const repo = path.dirname(fileURLToPath(import.meta.url));
const bin = path.join(repo, "minipack.ts");
const layouts = ["npm", "pnpm"] as const;

type Layout = (typeof layouts)[number];

// Helpers ------------------------------------------------

type FakePackage = {
  name: string;
  version: string;
  files?: Record<string, string>;
  license?: boolean;
  manifest?: Partial<PackageJson>;
  dependencies?: string[];
  direct?: boolean;
};

type FakeProject = {
  packages: FakePackage[];
  minipack: unknown;
  files?: Record<string, string>;
};

const tempDirs: string[] = [];

after(async () => {
  await Promise.all(tempDirs.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function writeFiles(root: string, files: Record<string, string>) {
  for (const [file, content] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }
}

function packageDir(layout: Layout, pkg: FakePackage) {
  if (layout === "npm") return path.join("node_modules", pkg.name);
  const store = `${pkg.name.replace("/", "+")}@${pkg.version}`;
  return path.join("node_modules", ".pnpm", store, "node_modules", pkg.name);
}

async function link(root: string, from: string, to: string) {
  await fs.mkdir(path.dirname(path.join(root, from)), { recursive: true });
  await fs.symlink(path.join(root, to), path.join(root, from), "dir");
}

async function writePackage(root: string, layout: Layout, pkg: FakePackage) {
  const dir = packageDir(layout, pkg);
  const manifest = {
    name: pkg.name,
    version: pkg.version,
    license: "MIT",
    type: "module",
    ...pkg.manifest,
  };
  const license: Record<string, string> =
    pkg.license === false ? {} : { LICENSE: `License of ${pkg.name}\n` };
  const files = pkg.files ?? { "index.js": `export const name = "${pkg.name}";\n` };

  await writeFiles(path.join(root, dir), {
    "package.json": JSON.stringify(manifest, null, 2),
    ...license,
    ...files,
  });
}

async function linkPnpmPackage(root: string, pkg: FakePackage, all: FakePackage[]) {
  const dir = packageDir("pnpm", pkg);
  if (pkg.direct !== false) await link(root, path.join("node_modules", pkg.name), dir);

  for (const name of pkg.dependencies ?? []) {
    const dep = all.find((p) => p.name === name)!;
    await link(
      root,
      path.join(path.dirname(dir), ...(pkg.name.includes("/") ? [".."] : []), name),
      packageDir("pnpm", dep),
    );
  }
}

async function createProject(layout: Layout, project: FakeProject): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "minipack-test-")));
  tempDirs.push(root);

  await writeFiles(root, {
    "package.json": JSON.stringify({ private: true, minipack: project.minipack }, null, 2),
    ...project.files,
  });

  for (const pkg of project.packages) await writePackage(root, layout, pkg);
  if (layout === "pnpm") {
    for (const pkg of project.packages) await linkPnpmPackage(root, pkg, project.packages);
  }

  const esbuild = await fs.realpath(path.join(repo, "node_modules", "esbuild"));
  await fs.mkdir(path.join(root, "node_modules"), { recursive: true });
  await fs.symlink(esbuild, path.join(root, "node_modules", "esbuild"), "dir");

  return root;
}

async function run(root: string, options: SyncOptions = {}) {
  return sync(await loadConfig(root), options);
}

async function tree(root: string): Promise<string[]> {
  const entries = await fs.readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(root, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .filter((file) => !file.startsWith("node_modules/"))
    .sort();
}

const asText = { serializers: [(value: unknown) => String(value)] };

async function read(root: string, file: string) {
  return fs.readFile(path.join(root, file), "utf8");
}

async function mtimes(root: string) {
  const files = await tree(root);
  const stats = await Promise.all(files.map((f) => fs.stat(path.join(root, f))));
  return Object.fromEntries(files.map((f, i) => [f, stats[i].mtimeMs]));
}

async function setVersion(root: string, layout: Layout, pkg: FakePackage, version: string) {
  const file = path.join(root, packageDir(layout, pkg), "package.json");
  const manifest = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, JSON.stringify({ ...manifest, version }, null, 2));
}

async function setConfig(root: string, minipack: unknown) {
  await writeFiles(root, { "package.json": JSON.stringify({ private: true, minipack }, null, 2) });
}

function plan(name: string, version: string, entry?: string, provides: string[] = []) {
  return {
    pkg: { spec: normalizeSpec(name, { provides }) } as never,
    dir: `${name}@${version}`,
    entry,
  };
}

// Fixtures -----------------------------------------------

const html = (imports: Record<string, string> = {}) => `<!doctype html>
<html>
  <head>
    <script type="importmap">
      ${JSON.stringify({ imports })}
    </script>
  </head>
</html>
`;

const fakeVue: FakePackage = {
  name: "fake-vue",
  version: "3.0.0",
  files: { "dist/browser.js": "export const ref = (v) => ({ value: v });\n", "index.js": "" },
  manifest: {
    peerDependencies: { typescript: "*" },
    peerDependenciesMeta: { typescript: { optional: true } },
  },
};

const fakeVueConfig = { import: "dist/browser.js", provides: ["@fake/reactivity"] };

const cssOnly: FakePackage = {
  name: "@scope/styles",
  version: "1.0.0",
  files: { "dist/style.css": "body {}\n", "dist/extra.css": ".x {}\n" },
  manifest: { exports: { "./style.css": "./dist/style.css" } },
};

const plugin: FakePackage = {
  name: "@scope/plugin",
  version: "2.0.0",
  files: { "mod.js": 'import { ref } from "fake-vue";\nexport const count = ref(0);\n' },
  manifest: {
    exports: { ".": { types: "./mod.d.ts", import: "./mod.js" } },
    peerDependencies: { "fake-vue": "^3" },
  },
};

function basicProject(): FakeProject {
  return {
    packages: [fakeVue, cssOnly, plugin],
    minipack: {
      references: ["index.html", "style/style.css"],
      packages: {
        "fake-vue": fakeVueConfig,
        "@scope/styles": { files: ["dist/*.css"] },
        "@scope/plugin": {},
      },
    },
    files: {
      "index.html": html({ app: "./app.js", "fake-vue": "./vendor/fake-vue@0.0.1/old.js" }),
      "style/style.css": '@import "../vendor/@scope/styles@0/dist/style.css";\n',
    },
  };
}

// Unit tests ---------------------------------------------

describe("reading the config", () => {
  async function configOf(minipack: unknown) {
    const root = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), "minipack-test-")));
    tempDirs.push(root);
    await fs.writeFile(path.join(root, "package.json"), JSON.stringify({ minipack }));
    return loadConfig(root);
  }

  it("has no warnings for a valid config", async () => {
    const config = await configOf({
      out: "lib",
      references: ["index.html"],
      packages: { a: "index.js", b: { import: false, files: [], bundle: true, provides: [] } },
    });

    assert.deepEqual(config.warnings, []);
  });

  it("warns about unknown options", async () => {
    const config = await configOf({
      vue: { import: "vue.js" },
      packages: { a: { import: "index.js", file: ["*.css"] } },
    });

    assert.deepEqual(config.warnings, [
      'unknown option "vue" in minipack',
      'unknown option "file" in minipack.packages["a"]',
    ]);
  });

  it("warns when there are no packages", async () => {
    assert.deepEqual((await configOf({})).warnings, ["no packages configured in minipack.packages"]);
    assert.deepEqual((await configOf({ packages: {} })).warnings, [
      "no packages configured in minipack.packages",
    ]);
  });
});

describe("finding a package's entry file", () => {
  it("uses an export given as a plain string", () => {
    assert.equal(defaultImport({ version: "1", exports: "./main.js" }), "./main.js");
  });

  it("picks the first matching condition and ignores type definitions", () => {
    const exports = { types: "./x.d.ts", node: "./node.js", import: "./x.mjs", default: "./x.js" };
    assert.equal(defaultImport({ version: "1", exports }), "./x.mjs");
  });

  it("prefers browser builds", () => {
    const exports = { browser: "./browser.js", import: "./x.mjs" };
    assert.equal(defaultImport({ version: "1", exports }), "./browser.js");
  });

  it("follows nested conditions", () => {
    const exports = { import: { types: "./x.d.ts", default: "./x.mjs" } };
    assert.equal(defaultImport({ version: "1", exports }), "./x.mjs");
  });

  it("uses the root export when there are several", () => {
    const exports = { ".": { import: "./root.js" }, "./sub": "./sub.js" };
    assert.equal(defaultImport({ version: "1", exports }), "./root.js");
  });

  it("falls back to module, then main", () => {
    assert.equal(defaultImport({ version: "1", module: "./m.js", main: "./c.js" }), "./m.js");
    assert.equal(defaultImport({ version: "1", main: "./c.js" }), "./c.js");
  });

  it("finds nothing for packages without a JavaScript entry", () => {
    const exports = { "./style.css": "./dist/style.css" };
    assert.equal(defaultImport({ version: "1", exports }), undefined);
  });
});

describe("finding which package a bundled file came from", () => {
  it("understands npm's layout", () => {
    assert.deepEqual(packageOfInput("/p", "node_modules/a/dist/x.js"), {
      name: "a",
      dir: "/p/node_modules/a",
    });
  });

  it("understands pnpm's layout", () => {
    const input = "node_modules/.pnpm/@s+b@1.0.0/node_modules/@s/b/x.js";
    assert.deepEqual(packageOfInput("/p", input), {
      name: "@s/b",
      dir: "/p/node_modules/.pnpm/@s+b@1.0.0/node_modules/@s/b",
    });
  });

  it("uses the innermost package for nested installs", () => {
    const input = "node_modules/a/node_modules/b/x.js";
    assert.equal(packageOfInput("/p", input)?.name, "b");
  });

  it("ignores files outside of installed packages", () => {
    assert.equal(packageOfInput("/p", "src/x.js"), undefined);
  });
});

describe("updating versions in referenced files", () => {
  const plans = [plan("vue", "3.5.0"), plan("@s/css", "2.0.0")];

  it("replaces outdated versions", () => {
    assert.equal(
      rewriteVersions("vendor/vue@3.4.0/a.js", "vendor", plans),
      "vendor/vue@3.5.0/a.js",
    );
  });

  it("leaves packages with similar names alone", () => {
    const text = "vendor/vue-router@1.0.0/a.js";
    assert.equal(rewriteVersions(text, "vendor", plans), text);
  });

  it("handles scoped packages", () => {
    assert.equal(
      rewriteVersions('"vendor/@s/css@1/x.css"', "vendor", plans),
      '"vendor/@s/css@2.0.0/x.css"',
    );
  });

  it("handles relative paths", () => {
    const text = "../vendor/vue@1/a.js ./vendor/vue@1/a.js";
    assert.equal(
      rewriteVersions(text, "vendor", plans),
      "../vendor/vue@3.5.0/a.js ./vendor/vue@3.5.0/a.js",
    );
  });

  it("leaves folders with similar names alone", () => {
    const text = "myvendor/vue@1/a.js";
    assert.equal(rewriteVersions(text, "vendor", plans), text);
  });
});

describe("updating the import map", () => {
  const plans = [plan("vue", "3.5.0", "dist/vue.js", ["@vue/reactivity"]), plan("css", "1.0.0")];

  function imports(text: string) {
    return JSON.parse(text.match(/importmap">([\s\S]*?)<\/script>/)![1]).imports;
  }

  it("adds vendored packages and the names they provide", () => {
    assert.deepEqual(imports(updateImportMap(html(), "vendor", plans)), {
      "@vue/reactivity": "./vendor/vue@3.5.0/dist/vue.js",
      vue: "./vendor/vue@3.5.0/dist/vue.js",
    });
  });

  it("keeps your own entries and removes outdated vendored ones", () => {
    const before = html({
      app: "./app.js",
      gone: "./vendor/gone@1/x.js",
      vue: "./vendor/vue@1/x.js",
    });
    assert.deepEqual(Object.keys(imports(updateImportMap(before, "vendor", plans))), [
      "app",
      "@vue/reactivity",
      "vue",
    ]);
  });

  it("keeps other parts of the import map", () => {
    const before = '<script type="importmap">{"scopes":{"/x/":{"a":"./a.js"}}}</script>';
    assert.match(updateImportMap(before, "vendor", plans), /"scopes"/);
  });

  it("points to the vendor folder relative to the page", () => {
    assert.equal(
      imports(updateImportMap(html(), "../vendor", plans)).vue,
      "../vendor/vue@3.5.0/dist/vue.js",
    );
  });

  it("keeps the indentation of the page", () => {
    assert.match(
      updateImportMap(html(), "vendor", plans),
      /\n    <script type="importmap">\n      \{\n        "imports"/,
    );
  });

  it("works with an empty import map", () => {
    const result = updateImportMap('<script type="importmap"></script>', "vendor", plans);
    assert.equal(imports(result).vue, "./vendor/vue@3.5.0/dist/vue.js");
  });

  it("leaves pages without an import map alone", () => {
    assert.equal(updateImportMap("<p>hi</p>", "vendor", plans), "<p>hi</p>");
  });

  it("is stable when run again", () => {
    const once = updateImportMap(html({ app: "./app.js" }), "vendor", plans);
    assert.equal(updateImportMap(once, "vendor", plans), once);
  });
});

describe("peer dependencies", () => {
  const pkg = (manifest: Partial<PackageJson>) => ({
    spec: normalizeSpec("lib", {}),
    manifest: { version: "1", ...manifest },
  });

  it("requires peers to be vendored as well", () => {
    assert.throws(
      () => checkPeers(pkg({ peerDependencies: { vue: "*" } }), new Set()),
      MinipackError,
    );
  });

  it("accepts peers that are vendored or provided", () => {
    assert.doesNotThrow(() =>
      checkPeers(pkg({ peerDependencies: { vue: "*" } }), new Set(["vue"])),
    );
  });

  it("ignores optional peers", () => {
    const manifest = {
      peerDependencies: { ts: "*" },
      peerDependenciesMeta: { ts: { optional: true } },
    };
    assert.doesNotThrow(() => checkPeers(pkg(manifest), new Set()));
  });
});

describe("choosing what to keep out of a bundle", () => {
  it("keeps out all other vendored packages, but not the bundled package itself", () => {
    const spec = normalizeSpec("lib", { provides: ["lib-core"] });
    const provided = new Set(["vue", "lib", "lib-core", "@vue/reactivity"]);
    assert.deepEqual(bundleExternals(spec, provided), ["@vue/reactivity", "vue"]);
  });
});

describe("checking imports in vendored files", () => {
  const file = path.join(repo, "minipack.test.ts");
  const mapped = new Set(["vue", "lib/"]);

  it("follows relative imports of existing files", () => {
    assert.deepEqual(checkSpecifier(file, "./minipack.ts", mapped), {
      follow: path.join(repo, "minipack.ts"),
    });
  });

  it("reports relative imports of missing files", () => {
    assert.match(checkSpecifier(file, "./missing.js", mapped).problem!, /doesn't exist/);
  });

  it("accepts names from the import map, including prefixes", () => {
    assert.deepEqual(checkSpecifier(file, "vue", mapped), {});
    assert.deepEqual(checkSpecifier(file, "lib/sub.js", mapped), {});
  });

  it("reports names missing from the import map", () => {
    assert.match(checkSpecifier(file, "react", mapped).problem!, /not in the import map/);
  });

  it("reports imports the browser can't load locally", () => {
    assert.match(checkSpecifier(file, "https://cdn.example/x.js", mapped).problem!, /network/);
    assert.match(checkSpecifier(file, "node:fs", mapped).problem!, /Node.js built-in/);
    assert.match(checkSpecifier(file, "/abs.js", mapped).problem!, /absolute path/);
  });

  it("accepts data URLs", () => {
    assert.deepEqual(checkSpecifier(file, "data:text/javascript,1", mapped), {});
  });
});

// Integration tests --------------------------------------

for (const layout of layouts) {
  describe(`vendoring packages (${layout} layout)`, () => {
    it("copies entries, extra files and licenses into versioned folders", async (t) => {
      const root = await createProject(layout, basicProject());
      const { changes, problems } = await run(root);

      assert.deepEqual(problems, []);
      t.assert.snapshot(changes);
      t.assert.snapshot(await tree(root));
      t.assert.snapshot(JSON.parse(await read(root, "vendor/minipack.json")));
      t.assert.snapshot(await read(root, "index.html"), asText);
      t.assert.snapshot(await read(root, "style/style.css"), asText);
    });

    it("changes nothing when run again", async () => {
      const root = await createProject(layout, basicProject());
      await run(root);
      const before = await mtimes(root);

      const { changes } = await run(root);
      assert.deepEqual(changes, []);
      assert.deepEqual(await mtimes(root), before);
    });

    it("only reports what's outdated in check mode", async () => {
      const root = await createProject(layout, basicProject());
      const before = await mtimes(root);

      const { changes } = await run(root, { check: true });
      assert.notEqual(changes.length, 0);
      assert.deepEqual(await mtimes(root), before);

      await run(root);
      assert.deepEqual((await run(root, { check: true })).changes, []);
    });

    it("replaces a package when its version changes", async () => {
      const root = await createProject(layout, basicProject());
      await run(root);
      await setVersion(root, layout, fakeVue, "3.1.0");

      const { changes } = await run(root);
      assert.deepEqual(changes, [
        "vendored fake-vue@3.1.0",
        "removed fake-vue@3.0.0",
        "updated index.html",
      ]);
      assert.ok(existsSync(path.join(root, "vendor/fake-vue@3.1.0/dist/browser.js")));
      assert.ok(!existsSync(path.join(root, "vendor/fake-vue@3.0.0")));
      assert.match(await read(root, "index.html"), /vendor\/fake-vue@3\.1\.0\//);
    });

    it("removes packages that are no longer configured, including empty scope folders", async () => {
      const project = basicProject();
      const root = await createProject(layout, project);
      await run(root);

      const config = project.minipack as { packages: Record<string, unknown> };
      const kept = Object.entries(config.packages).filter(([name]) => !name.startsWith("@scope/"));
      await setConfig(root, { ...config, packages: Object.fromEntries(kept) });

      await run(root);
      assert.ok(!existsSync(path.join(root, "vendor/@scope")));
    });

    it("rebuilds a package when its configuration changes", async () => {
      const project = basicProject();
      const root = await createProject(layout, project);
      await run(root);

      const config = project.minipack as { packages: Record<string, unknown> };
      const packages = { ...config.packages, "@scope/styles": { files: ["dist/style.css"] } };
      await setConfig(root, { ...config, packages });

      const { changes } = await run(root);
      assert.deepEqual(changes, ["vendored @scope/styles@1.0.0"]);
      assert.ok(!existsSync(path.join(root, "vendor/@scope/styles@1.0.0/dist/extra.css")));
    });

    it("doesn't map packages whose main export isn't JavaScript", async () => {
      const css = {
        name: "css-main",
        version: "1.0.0",
        files: { "main.css": "body {}\n" },
        manifest: { main: "main.css", exports: { ".": "./main.css" } },
      };
      const root = await createProject(layout, {
        packages: [css],
        minipack: { references: ["index.html"], packages: { "css-main": { files: ["main.css"] } } },
        files: { "index.html": html() },
      });

      assert.deepEqual(await run(root).then((r) => r.problems), []);
      assert.doesNotMatch(await read(root, "index.html"), /css-main/);
    });

    it("fails without leaving anything behind when a package has no license", async () => {
      const unlicensed = { name: "unlicensed", version: "1.0.0", license: false };
      const root = await createProject(layout, {
        packages: [unlicensed],
        minipack: { packages: { unlicensed: {} } },
      });

      await assert.rejects(run(root), /unlicensed has no license file/);
      assert.deepEqual(await fs.readdir(path.join(root, "vendor")), []);
    });

    it("fails when a required peer is not vendored", async () => {
      const root = await createProject(layout, {
        packages: [fakeVue, plugin],
        minipack: { packages: { "@scope/plugin": {} } },
      });

      await assert.rejects(run(root), /@scope\/plugin expects fake-vue as peer/);
    });

    it("fails when a package is not installed", async () => {
      const root = await createProject(layout, {
        packages: [],
        minipack: { packages: { missing: {} } },
      });
      await assert.rejects(run(root), /missing is not installed/);
    });

    it("fails when a file pattern matches nothing", async () => {
      const root = await createProject(layout, {
        packages: [cssOnly],
        minipack: { packages: { "@scope/styles": { files: ["dist/*.woff2"] } } },
      });

      await assert.rejects(run(root), /nothing matches "dist\/\*.woff2"/);
    });

    it("reports imports of files that weren't copied", async () => {
      const lib = {
        name: "lib",
        version: "1.0.0",
        files: { "a.js": 'export * from "./b.js";\n', "b.js": "" },
      };
      const root = await createProject(layout, {
        packages: [lib],
        minipack: { packages: { lib: "a.js" } },
      });

      const { problems } = await run(root);
      assert.deepEqual(problems, ['vendor/lib@1.0.0/a.js: "./b.js" doesn\'t exist']);
    });

    it("follows relative imports between copied files", async () => {
      const lib = {
        name: "lib",
        version: "1.0.0",
        files: { "a.js": 'export * from "./b.js";\n', "b.js": 'import "missing";\n' },
      };
      const root = await createProject(layout, {
        packages: [lib],
        minipack: { packages: { lib: { import: "a.js", files: ["b.js"] } } },
      });

      const { problems } = await run(root);
      assert.deepEqual(problems, ['vendor/lib@1.0.0/b.js: "missing" is not in the import map']);
    });

    it("accepts imports of names that another package provides", async () => {
      const lib = {
        name: "lib",
        version: "1.0.0",
        files: { "index.js": 'import "@fake/reactivity";\n' },
      };
      const root = await createProject(layout, {
        packages: [fakeVue, lib],
        minipack: { packages: { "fake-vue": fakeVueConfig, lib: {} } },
      });

      assert.deepEqual((await run(root)).problems, []);
    });
  });

  describe(`bundling packages (${layout} layout)`, () => {
    const helper: FakePackage = {
      name: "@scope/helper",
      version: "1.2.0",
      direct: false,
      files: { "index.js": "export const twice = (x) => x * 2;\n" },
    };

    const widget: FakePackage = {
      name: "widget",
      version: "4.0.0",
      dependencies: ["@scope/helper", "fake-vue"],
      files: {
        "index.js": [
          'import { twice } from "@scope/helper";',
          'import { ref } from "fake-vue";',
          'import "@fake/reactivity";',
          "if (process.env.NODE_ENV !== 'production') console.log('dev');",
          "export const value = ref(twice(21));",
        ].join("\n"),
      },
      manifest: { peerDependencies: { "fake-vue": "^3" } },
    };

    function bundleProject(): FakeProject {
      return {
        packages: [fakeVue, helper, widget],
        minipack: { packages: { "fake-vue": fakeVueConfig, widget: { bundle: true } } },
      };
    }

    it("inlines dependencies but keeps vendored packages and the names they provide external", async (t) => {
      const root = await createProject(layout, bundleProject());
      const { problems } = await run(root);
      const output = await read(root, "vendor/widget@4.0.0/index.js");

      assert.deepEqual(problems, []);
      assert.match(output, /from"fake-vue"/);
      assert.match(output, /import"@fake\/reactivity"/);
      assert.doesNotMatch(output, /export const ref/);
      assert.match(output, /\*2/);
      assert.doesNotMatch(output, /process\.env|dev/);
      t.assert.snapshot(await tree(root));
    });

    it("records which packages went into a bundle", async () => {
      const root = await createProject(layout, bundleProject());
      await run(root);

      const manifest = JSON.parse(await read(root, "vendor/minipack.json"));
      const [bundled] = manifest.packages.widget.bundled;
      assert.equal(bundled.name, "@scope/helper");
      assert.equal(bundled.version, "1.2.0");
      assert.ok(existsSync(path.join(root, bundled.path, "package.json")));
    });

    it("rebuilds a bundle when a bundled dependency changes version", async () => {
      const root = await createProject(layout, bundleProject());
      await run(root);
      await setVersion(root, layout, helper, "1.3.0");

      assert.deepEqual((await run(root)).changes, ["vendored widget@4.0.0"]);
    });

    it("rebuilds every bundle when the set of vendored packages changes", async () => {
      const project = bundleProject();
      const root = await createProject(layout, {
        ...project,
        packages: [...project.packages, cssOnly],
      });
      await run(root);

      const config = project.minipack as { packages: Record<string, unknown> };
      await setConfig(root, {
        packages: { ...config.packages, "@scope/styles": { files: ["dist/*.css"] } },
      });

      const { changes } = await run(root);
      assert.deepEqual(changes, ["vendored widget@4.0.0", "vendored @scope/styles@1.0.0"]);
    });

    it("fails when a bundled dependency has no license", async () => {
      const project = bundleProject();
      const packages = project.packages.map((p) => (p === helper ? { ...p, license: false } : p));
      const root = await createProject(layout, { ...project, packages });

      await assert.rejects(run(root), /bundled dependency @scope\/helper has no license file/);
    });

    it("fails when bundling requires esbuild but it isn't installed", async () => {
      const root = await createProject(layout, bundleProject());
      await fs.rm(path.join(root, "node_modules", "esbuild"));

      await assert.rejects(run(root), /bundling needs esbuild/);
    });
  });
}

describe("bundling packages (edge cases)", () => {
  it("refuses to bundle a second copy of a vendored package", async () => {
    const sneaky = {
      name: "sneaky",
      version: "1.0.0",
      files: { "index.js": 'export * from "../fake-vue/dist/browser.js";\n' },
    };
    const root = await createProject("npm", {
      packages: [fakeVue, sneaky],
      minipack: { packages: { "fake-vue": fakeVueConfig, sneaky: { bundle: true } } },
    });

    await assert.rejects(run(root), /sneaky: bundle would contain a copy of fake-vue/);
  });
});

describe("command line", () => {
  function cli(root: string, args: string[] = []) {
    const { FORCE_COLOR, ...env } = process.env;
    return spawnSync(bin, args, { cwd: root, encoding: "utf8", env: { ...env, NO_COLOR: "1" } });
  }

  it("runs as an executable", async () => {
    const root = await createProject("pnpm", basicProject());
    const result = cli(root);

    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /vendored fake-vue@3\.0\.0/);
  });

  it("fails the check when something is outdated, and passes once vendored", async () => {
    const root = await createProject("pnpm", basicProject());
    assert.equal(cli(root, ["--check"]).status, 1);

    cli(root);
    const result = cli(root, ["--check"]);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /everything up to date/);
  });

  it("fails when vendored files have broken imports", async () => {
    const lib = { name: "lib", version: "1.0.0", files: { "index.js": 'import "nope";\n' } };
    const root = await createProject("pnpm", {
      packages: [lib],
      minipack: { packages: { lib: {} } },
    });
    const result = cli(root);

    assert.equal(result.status, 1);
    assert.match(
      result.stderr,
      /✗ broken import in vendor\/lib@1\.0\.0\/index\.js: "nope" is not in the import map/,
    );
  });

  it("warns about unknown options without failing", async () => {
    const root = await createProject("pnpm", { packages: [], minipack: { vue: {} } });
    const result = cli(root);

    assert.equal(result.status, 0);
    assert.match(result.stderr, /△ unknown option "vue" in minipack/);
  });

  it("explains errors without a stack trace", async () => {
    const root = await createProject("pnpm", {
      packages: [],
      minipack: { packages: { missing: {} } },
    });
    const result = cli(root);

    assert.equal(result.status, 1);
    assert.equal(result.stderr.trim(), "✗ missing is not installed, add it to devDependencies");
  });
});

describe("import map entries", () => {
  it("skips packages without a JavaScript entry", () => {
    assert.deepEqual(importMapEntries([plan("css", "1.0.0")], "vendor"), {});
  });
});
