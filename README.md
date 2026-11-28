# Minipack 🦔

**Vendor npm packages for web apps without build tools**

- 📦 Copies the files you need into `vendor/<name>@<version>/`, always with their licenses
- 🗺️ Keeps the import map in your HTML up to date, so `import { ref } from "vue"` works
- 🧩 Bundles packages that need a bundler with esbuild, but keeps shared packages like Vue in a single copy
- 🔍 Checks that every import in the vendored files resolves
- 🤝 Leaves versions, lockfiles, types, and update tools like Renovate to npm or pnpm

## Installation

Minipack needs [Node](https://nodejs.org/) 26 or newer. For bundling, add [esbuild](https://esbuild.github.io/) to your project's `devDependencies`.

Minipack is a single TypeScript file. Node doesn't run TypeScript from inside `node_modules`, so link a local clone:

```sh
pnpm install --save-dev link:path/to/minipack
```

Alternatively, copy [minipack.ts](./minipack.ts) into your project and run `./minipack.ts` instead of `minipack`.

## How it works

You install dependencies with your package manager as usual and keep `node_modules` out of version control. Minipack copies the configured files of each package from `node_modules` into `vendor/<name>@<version>/`. It always copies the package's license files too. For packages marked for bundling, esbuild builds a single file instead. Other vendored packages stay external in that bundle.

Minipack then removes versions you no longer need and writes what it vendored to `vendor/minipack.json`. It updates the import map and any `vendor/<name>@<version>/` paths in the files you list. Finally, it checks that all imports in the vendored files resolve.

You commit `vendor/`, so any static file server can run the app. You only need Node and `node_modules` when you change dependencies.

## Usage

Configure Minipack in your `package.json`:

```jsonc
{
  "scripts": { "vendor": "minipack" },
  "minipack": {
    // Files where import maps and vendor paths are kept up to date
    "references": ["index.html", "style.css"],
    "packages": {
      // Copy a specific file. "provides" adds more names for it to the import map
      "vue": {
        "import": "dist/vue.esm-browser.prod.js",
        "provides": ["@vue/runtime-dom", "@vue/runtime-core", "@vue/reactivity"]
      },
      // Bundle with esbuild, for packages with dependencies or Node-isms
      "@floating-ui/dom": { "bundle": true },
      // Copy the entry from the package's "exports"
      "@andreasphil/js-inverted-index": {},
      // Copy extra files like CSS
      "modern-normalize": { "files": ["modern-normalize.css"] }
    }
  }
}
```

Add an empty `<script type="importmap"></script>` to your HTML. Reference other files like CSS by their path. Use any version as a placeholder. Minipack replaces it with the real one on the next run:

```css
@import "./vendor/modern-normalize@0/modern-normalize.css";
```

Then run Minipack:

```sh
pnpm vendor                 # vendor packages and update references
pnpm exec minipack --check  # change nothing, exit 1 if vendor/ is out of date
```

To update a package, install the new version with your package manager. Then run `pnpm vendor` again. The [example](./example) folder has a complete project.

## Development

Tools: [Node](https://nodejs.org/) ∙ [TypeScript](https://www.typescriptlang.org/) ∙ [pnpm](https://pnpm.io/) ∙ [Node's test runner](https://nodejs.org/en/learn/test-runner/introduction) ∙ [esbuild](https://esbuild.github.io/)

```sh
node --run typecheck  # type check
node --run test       # run tests
node --run test:e2e   # vendor the example project and check the result
```

## Credits

- Open source packages listed in [package.json](./package.json)

Thanks 🙏
