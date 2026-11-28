#!/usr/bin/env -S node --experimental-vm-modules --disable-warning=ExperimentalWarning
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs, styleText } from "node:util";
import vm from "node:vm";
// Utilities ----------------------------------------------
const LICENSE_FILE = /^(licen[cs]e|copying|notice)\b/i;
const IMPORT_CONDITIONS = ["browser", "production", "import", "module", "default"];
const IMPORT_MAP = /(<script\s+type=["']importmap["'][^>]*>)([\s\S]*?)(<\/script>)/;
const MANIFEST = "minipack.json";
const JS_FILE = /\.m?js$/;
export class MinipackError extends Error {
}
function fail(message) {
    throw new MinipackError(message);
}
async function readJson(file) {
    return JSON.parse(await fs.readFile(file, "utf8"));
}
function withoutDotSlash(file) {
    return file.replace(/^\.\//, "");
}
function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function toPosix(file) {
    return file.split(path.sep).join("/");
}
// Config -------------------------------------------------
export function normalizeSpec(name, spec) {
    const obj = typeof spec === "string" ? { import: spec } : spec;
    return {
        name,
        import: obj.import,
        files: obj.files ?? [],
        bundle: obj.bundle ?? false,
        provides: obj.provides ?? [],
    };
}
export async function loadConfig(root) {
    const pkg = await readJson(path.join(root, "package.json"));
    const config = pkg.minipack ?? fail('no "minipack" field in package.json');
    const specs = Object.entries(config.packages ?? {});
    return {
        root,
        out: toPosix(path.normalize(config.out ?? "vendor")),
        references: config.references ?? [],
        specs: specs.map(([name, spec]) => normalizeSpec(name, spec)),
    };
}
// Packages -----------------------------------------------
async function loadPackage(root, spec) {
    const link = path.join(root, "node_modules", spec.name);
    if (!existsSync(link))
        fail(`${spec.name} is not installed, add it to devDependencies`);
    const dir = await fs.realpath(link);
    const manifest = await readJson(path.join(dir, "package.json"));
    return { spec, dir, manifest, version: manifest.version };
}
export function pickCondition(target) {
    if (typeof target === "string")
        return target;
    if (!target || typeof target !== "object" || Array.isArray(target))
        return undefined;
    const matching = Object.entries(target).filter(([c]) => IMPORT_CONDITIONS.includes(c));
    for (const [, value] of matching) {
        const resolved = pickCondition(value);
        if (resolved)
            return resolved;
    }
    return undefined;
}
export function defaultImport(manifest) {
    const { exports } = manifest;
    const hasSubpaths = !!exports && typeof exports === "object" && Object.keys(exports).some((k) => k.startsWith("."));
    const root = hasSubpaths ? exports["."] : exports;
    return pickCondition(root) ?? manifest.module ?? manifest.main;
}
function entryFile(pkg) {
    if (pkg.spec.bundle)
        return "index.js";
    if (pkg.spec.import === false)
        return undefined;
    if (pkg.spec.import)
        return withoutDotSlash(pkg.spec.import);
    const fallback = existsSync(path.join(pkg.dir, "index.js")) ? "index.js" : undefined;
    const file = defaultImport(pkg.manifest) ?? fallback;
    return file && JS_FILE.test(file) ? withoutDotSlash(file) : undefined;
}
export function checkPeers(pkg, provided) {
    const meta = pkg.manifest.peerDependenciesMeta ?? {};
    const peers = Object.keys(pkg.manifest.peerDependencies ?? {});
    const missing = peers.filter((p) => !meta[p]?.optional && !provided.has(p));
    if (missing.length) {
        fail(`${pkg.spec.name} expects ${missing.join(", ")} as peer, add to minipack.packages`);
    }
}
export function bundleExternals(spec, provided) {
    const own = new Set([spec.name, ...spec.provides]);
    return [...provided].filter((name) => !own.has(name)).sort();
}
function hashOf(pkg, externals) {
    const input = JSON.stringify({ version: pkg.version, spec: pkg.spec, externals });
    return createHash("sha256").update(input).digest("hex").slice(0, 16);
}
// Building -----------------------------------------------
async function copyLicenses(fromDir, toDir) {
    const entries = await fs.readdir(fromDir, { withFileTypes: true });
    const licenses = entries.filter((e) => e.isFile() && LICENSE_FILE.test(e.name));
    await fs.mkdir(toDir, { recursive: true });
    const copies = licenses.map((l) => fs.copyFile(path.join(fromDir, l.name), path.join(toDir, l.name)));
    await Promise.all(copies);
    return licenses.length;
}
async function copyFiles(pkg, dest) {
    const entry = entryFile(pkg);
    const patterns = [entry, ...pkg.spec.files].filter((p) => p !== undefined).map(withoutDotSlash);
    for (const pattern of patterns) {
        const matches = await Array.fromAsync(fs.glob(pattern, { cwd: pkg.dir }));
        if (!matches.length)
            fail(`${pkg.spec.name}: nothing matches "${pattern}"`);
        const copies = matches.map((m) => fs.cp(path.join(pkg.dir, m), path.join(dest, m), { recursive: true }));
        await Promise.all(copies);
    }
}
async function loadEsbuild(root) {
    const require = createRequire(path.join(root, "package.json"));
    try {
        return await import(pathToFileURL(require.resolve("esbuild")).href);
    }
    catch {
        fail("bundling needs esbuild, add it to devDependencies");
    }
}
export function packageOfInput(root, input) {
    const index = input.lastIndexOf("node_modules/");
    if (index === -1)
        return undefined;
    const [first, second] = input.slice(index + "node_modules/".length).split("/");
    const name = first.startsWith("@") ? `${first}/${second}` : first;
    const dir = path.join(root, input.slice(0, index), "node_modules", name);
    return { name, dir };
}
async function bundle(pkg, dest, externals, root) {
    const esbuild = await loadEsbuild(root);
    const entry = typeof pkg.spec.bundle === "string" ? path.join(pkg.dir, pkg.spec.bundle) : pkg.spec.name;
    const result = await esbuild.build({
        absWorkingDir: root,
        entryPoints: [entry],
        outfile: path.join(dest, "index.js"),
        bundle: true,
        format: "esm",
        platform: "browser",
        conditions: ["production"],
        define: { "process.env.NODE_ENV": '"production"' },
        external: externals.flatMap((name) => [name, `${name}/*`]),
        minify: true,
        metafile: true,
        logLevel: "silent",
    });
    const inputs = Object.keys(result.metafile.inputs).map((i) => packageOfInput(root, i));
    const included = new Map(inputs.filter((i) => i && i.dir !== pkg.dir).map((i) => [i.name, i.dir]));
    const duplicated = [...included.keys()].filter((name) => externals.includes(name));
    if (duplicated.length) {
        fail(`${pkg.spec.name}: bundle would contain a copy of ${duplicated.join(", ")}`);
    }
    const bundled = [];
    for (const [name, dir] of [...included].sort(([a], [b]) => a.localeCompare(b))) {
        const count = await copyLicenses(dir, path.join(dest, "licenses", name));
        if (!count)
            fail(`${pkg.spec.name}: bundled dependency ${name} has no license file`);
        const { version } = await readJson(path.join(dir, "package.json"));
        bundled.push({ name, version, path: toPosix(path.relative(root, dir)) });
    }
    return bundled;
}
async function buildPackage(config, plan) {
    const outDir = path.join(config.root, config.out);
    await fs.mkdir(outDir, { recursive: true });
    const tmp = await fs.mkdtemp(path.join(outDir, ".tmp-"));
    try {
        let bundled;
        if (plan.pkg.spec.bundle)
            bundled = await bundle(plan.pkg, tmp, plan.externals, config.root);
        else
            await copyFiles(plan.pkg, tmp);
        const count = await copyLicenses(plan.pkg.dir, tmp);
        if (!count)
            fail(`${plan.pkg.spec.name} has no license file`);
        const target = path.join(outDir, plan.dir);
        await fs.rm(target, { recursive: true, force: true });
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.rename(tmp, target);
        return bundled;
    }
    finally {
        await fs.rm(tmp, { recursive: true, force: true });
    }
}
// References ---------------------------------------------
export function rewriteVersions(text, out, plans) {
    return plans.reduce((result, plan) => {
        const prefix = `${out}/${plan.pkg.spec.name}@`;
        const pattern = new RegExp(`(?<![\\w.-])${escapeRegExp(prefix)}[^/\\s"'\`)]+/`, "g");
        return result.replace(pattern, `${out}/${plan.dir}/`);
    }, text);
}
export function importMapEntries(plans, relOut) {
    const base = relOut.startsWith("..") ? relOut : `./${relOut}`;
    const withEntry = plans.filter((p) => p.entry);
    const pairs = withEntry.flatMap((p) => {
        const url = `${base}/${p.dir}/${p.entry}`;
        return [p.pkg.spec.name, ...p.pkg.spec.provides].map((name) => [name, url]);
    });
    return Object.fromEntries(pairs.sort(([a], [b]) => a.localeCompare(b)));
}
function isVendored(url, relOut) {
    return path.posix.normalize(url).startsWith(`${relOut}/`);
}
export function updateImportMap(html, relOut, plans) {
    const match = html.match(IMPORT_MAP);
    if (!match || match.index === undefined)
        return html;
    const [whole, open, json, close] = match;
    const map = JSON.parse(json.trim() || "{}");
    const ours = importMapEntries(plans, relOut);
    const current = Object.entries(map.imports ?? {});
    const theirs = current.filter(([name, url]) => !(name in ours) && !isVendored(url, relOut));
    const updated = { ...map, imports: { ...Object.fromEntries(theirs), ...ours } };
    const lineStart = html.lastIndexOf("\n", match.index) + 1;
    const indent = html.slice(lineStart, match.index).match(/^\s*/)[0];
    const body = JSON.stringify(updated, null, 2).replaceAll("\n", `\n${indent}  `);
    const replacement = `${open}\n${indent}  ${body}\n${indent}${close}`;
    return html.slice(0, match.index) + replacement + html.slice(match.index + whole.length);
}
async function updateReferences(config, plans, check, log) {
    for (const file of config.references) {
        const abs = path.join(config.root, file);
        const outDir = path.join(config.root, config.out);
        const relOut = toPosix(path.relative(path.dirname(abs), outDir));
        const before = await fs.readFile(abs, "utf8");
        const after = updateImportMap(rewriteVersions(before, config.out, plans), relOut, plans);
        if (after === before)
            continue;
        log(`${check ? "outdated" : "updated"} ${file}`);
        if (!check)
            await fs.writeFile(abs, after);
    }
}
// Verification -------------------------------------------
function moduleRequests(source, identifier) {
    const SourceTextModule = vm.SourceTextModule;
    if (!SourceTextModule)
        fail("verifying imports needs node --experimental-vm-modules");
    const mod = new SourceTextModule(source, { identifier });
    return mod.moduleRequests.map((r) => r.specifier);
}
export function checkSpecifier(file, specifier, mapped) {
    if (/^\.{1,2}\//.test(specifier)) {
        const target = path.resolve(path.dirname(file), specifier.replace(/[?#].*$/, ""));
        return existsSync(target) ? { follow: target } : { problem: `"${specifier}" doesn't exist` };
    }
    if (specifier.startsWith("/"))
        return { problem: `"${specifier}" is an absolute path` };
    if (/^https?:/.test(specifier))
        return { problem: `"${specifier}" loads from the network` };
    if (specifier.startsWith("node:"))
        return { problem: `"${specifier}" is a Node.js built-in` };
    if (/^[a-z][a-z\d+.-]*:/i.test(specifier))
        return {};
    const prefixes = [...mapped].filter((key) => key.endsWith("/"));
    const isMapped = mapped.has(specifier) || prefixes.some((p) => specifier.startsWith(p));
    return isMapped ? {} : { problem: `"${specifier}" is not in the import map` };
}
async function verifyImports(config, plans) {
    const outDir = path.join(config.root, config.out);
    const mapped = new Set(Object.keys(importMapEntries(plans, config.out)));
    const entries = plans.filter((p) => p.entry).map((p) => path.join(outDir, p.dir, p.entry));
    const queue = entries.filter((file) => existsSync(file));
    const seen = new Set();
    const problems = [];
    while (queue.length) {
        const file = queue.pop();
        if (seen.has(file))
            continue;
        seen.add(file);
        const rel = toPosix(path.relative(config.root, file));
        const source = await fs.readFile(file, "utf8");
        let specifiers;
        try {
            specifiers = moduleRequests(source, file);
        }
        catch (error) {
            if (error instanceof MinipackError)
                throw error;
            problems.push(`${rel}: can't be parsed as a module (${error.message})`);
            continue;
        }
        for (const specifier of specifiers) {
            const { follow, problem } = checkSpecifier(file, specifier, mapped);
            if (problem)
                problems.push(`${rel}: ${problem}`);
            if (follow)
                queue.push(follow);
        }
    }
    return problems.sort();
}
// Sync ---------------------------------------------------
async function readManifest(outDir) {
    const file = path.join(outDir, MANIFEST);
    return existsSync(file) ? readJson(file) : { packages: {} };
}
async function bundledUnchanged(root, bundled = []) {
    const checks = bundled.map(async (b) => {
        const file = path.join(root, b.path, "package.json");
        if (!existsSync(file))
            return false;
        return (await readJson(file)).version === b.version;
    });
    return (await Promise.all(checks)).every(Boolean);
}
async function planPackage(config, pkg, provided, previous) {
    const externals = pkg.spec.bundle ? bundleExternals(pkg.spec, provided) : [];
    const dir = `${pkg.spec.name}@${pkg.version}`;
    const hash = hashOf(pkg, externals);
    const prev = previous.packages[pkg.spec.name];
    const exists = existsSync(path.join(config.root, config.out, dir));
    const sameInputs = prev?.hash === hash && prev?.dir === dir && exists;
    const upToDate = sameInputs && (await bundledUnchanged(config.root, prev.bundled));
    return { pkg, externals, dir, hash, entry: entryFile(pkg), upToDate, bundled: prev?.bundled };
}
async function planPackages(config, previous) {
    const packages = await Promise.all(config.specs.map((s) => loadPackage(config.root, s)));
    const provided = new Set(packages.flatMap((p) => [p.spec.name, ...p.spec.provides]));
    packages.forEach((p) => checkPeers(p, provided));
    return Promise.all(packages.map((pkg) => planPackage(config, pkg, provided, previous)));
}
async function removeStale(outDir, dirs) {
    for (const dir of dirs) {
        await fs.rm(path.join(outDir, dir), { recursive: true, force: true });
        const parent = path.dirname(dir);
        if (parent === ".")
            continue;
        const remaining = await fs.readdir(path.join(outDir, parent)).catch(() => []);
        if (!remaining.length)
            await fs.rm(path.join(outDir, parent), { recursive: true, force: true });
    }
}
function manifestOf(plans) {
    const entries = plans.map((p) => [
        p.pkg.spec.name,
        {
            version: p.pkg.version,
            license: p.pkg.manifest.license ?? null,
            dir: p.dir,
            import: p.entry ?? null,
            hash: p.hash,
            ...(p.bundled ? { bundled: p.bundled } : {}),
        },
    ]);
    return { packages: Object.fromEntries(entries.sort(([a], [b]) => a.localeCompare(b))) };
}
async function syncManifest(outDir, plans, check) {
    const file = path.join(outDir, MANIFEST);
    const manifest = `${JSON.stringify(manifestOf(plans), null, 2)}\n`;
    const current = existsSync(file) ? await fs.readFile(file, "utf8") : "";
    if (manifest === current)
        return false;
    if (!check)
        await fs.writeFile(file, manifest);
    return true;
}
export async function sync(config, options = {}) {
    const check = options.check ?? false;
    const outDir = path.join(config.root, config.out);
    const previous = await readManifest(outDir);
    const plans = await planPackages(config, previous);
    const changes = [];
    const log = (line) => {
        changes.push(line);
        options.log?.(line);
    };
    for (const plan of plans.filter((p) => !p.upToDate)) {
        log(`${check ? "outdated" : "vendored"} ${plan.dir}`);
        if (!check)
            plan.bundled = await buildPackage(config, plan);
    }
    const current = new Set(plans.map((p) => p.dir));
    const stale = Object.values(previous.packages).map((e) => e.dir).filter((d) => !current.has(d));
    stale.forEach((dir) => log(`${check ? "stale" : "removed"} ${dir}`));
    if (!check)
        await removeStale(outDir, stale);
    if (plans.length || existsSync(outDir)) {
        if (!check)
            await fs.mkdir(outDir, { recursive: true });
        const manifestChanged = await syncManifest(outDir, plans, check);
        if (manifestChanged && check)
            log(`outdated ${config.out}/${MANIFEST}`);
    }
    await updateReferences(config, plans, check, log);
    const problems = await verifyImports(config, plans);
    return { changes, problems };
}
const FACE = "(∩ᵔᴥᵔ)⊃━☆";
const MARKERS = {
    vendored: ["green", "✓"],
    updated: ["green", "✓"],
    removed: ["green", "✓"],
    outdated: ["yellow", "△"],
    stale: ["yellow", "△"],
};
function paint(color, text, stream = process.stdout) {
    return styleText(color, text, { stream });
}
function banner(text) {
    const rule = "─".repeat(text.length + 4);
    console.log(`\n ${paint("magenta", `╭${rule}╮`)}`);
    console.log(` ${paint("magenta", "│")}  ${paint("bold", text)}  ${paint("magenta", "│")}  ${paint("gray", FACE)}`);
    console.log(` ${paint("magenta", `╰${rule}╯`)}\n`);
}
function subject(text) {
    const at = text.lastIndexOf("@");
    if (at <= 0)
        return paint("bold", text);
    return paint("bold", text.slice(0, at)) + paint("gray", text.slice(at));
}
function printChange(line) {
    const [verb, ...rest] = line.split(" ");
    const [color, marker] = MARKERS[verb] ?? ["blue", "→"];
    console.log(` ${paint(color, marker)} ${verb} ${subject(rest.join(" "))}`);
}
function printError(message) {
    console.error(` ${paint("red", "✗", process.stderr)} ${message}`);
}
// Main ---------------------------------------------------
async function main() {
    const { values } = parseArgs({ options: { check: { type: "boolean", default: false } } });
    const config = await loadConfig(await fs.realpath(process.cwd()));
    banner(values.check ? "minipack --check" : "minipack");
    const { changes, problems } = await sync(config, { check: values.check, log: printChange });
    if (!changes.length)
        console.log(` ${paint("green", "✓")} everything up to date`);
    problems.forEach((p) => printError(`broken import in ${p}`));
    console.log();
    if ((values.check && changes.length) || problems.length)
        process.exitCode = 1;
}
if (import.meta.main) {
    try {
        await main();
    }
    catch (error) {
        if (!(error instanceof MinipackError))
            throw error;
        printError(error.message);
        console.error();
        process.exitCode = 1;
    }
}
