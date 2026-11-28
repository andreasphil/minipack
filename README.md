# Minipack 🦔

**Use npm packages in web apps without build tools**

> [!CAUTION]
> 
> Highly experimental, opinionated, entirely vibecoded, and probably a bad idea altogether 🙂‍↔️

- 🚕 Copy modules, styles, and more from `node_modules` into your codebase, use them without bundling
- 🗺️ Creates and maintains import maps in HTML automatically
- 🧵 Bundles packages that need a bundler once with esbuild
- 🧪 Validates imports in vendored files

## Installation

Minipack needs [Node](https://nodejs.org/) 26 or newer. For bundling, add [esbuild](https://esbuild.github.io/) to your project's `devDependencies`.

With a package manager:

```sh
pnpm install --save-dev github:andreasphil/minipack#<tag>
```

Alternatively, copy [dist/minipack.js](./dist/minipack.js) into your project and run `./minipack.js` instead of `minipack`.

## How it works

Browsers can load ES modules directly. With an [import map](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/script/type/importmap), you can write `import { ref } from "vue"` without a bundler. But the packages live in `node_modules`, which you don't deploy. Some packages also won't run in a browser without bundling. Minipack copies the packages you need into your project, bundles the ones you mark for it, and writes the import map for you.

You install dependencies with your package manager as usual. Minipack copies the configured files of each package from `node_modules` into `vendor/<name>@<version>/`. It always copies the package's license files too. For packages marked for bundling, esbuild builds a single file instead. Other vendored packages stay external in that bundle.

Minipack then removes versions you no longer need and writes what it vendored to `vendor/minipack.json`. It updates the import map and any `vendor/<name>@<version>/` paths in the files you list. Finally, it checks that all imports in the vendored files resolve.

You commit `vendor/`, so any static file server can run the app. You only need Node and `node_modules` when you change dependencies.

## Usage

Configure Minipack in your `package.json`:

```jsonc
{
  "scripts": { 
    "vendor": "minipack"
  },
  "minipack": {
    // Your "entrypoints". Minipack will keep import maps and file references up date there.
    "references": ["index.html", "style.css"],
    
    "packages": {
      // The easiest case: copy the entry from package.json exports.
      "@andreasphil/js-inverted-index": {},
      
      // Copy a specific file. "provides" adds more names for it to the import map
      "vue": {
        "import": "dist/vue.esm-browser.prod.js",
        "provides": ["@vue/runtime-dom", "@vue/runtime-core", "@vue/reactivity"]
      },
      
      // Bundle with esbuild, for packages with dependencies or Node-isms
      "@floating-ui/dom": { "bundle": true },
      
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
node --run build      # build dist/minipack.js
node --run test:e2e   # vendor the example project and check the result
```

## Credits

- Open source packages listed in [package.json](./package.json)

Thanks 🙏
