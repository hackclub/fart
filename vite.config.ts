import react from '@vitejs/plugin-react-swc'
import { build, transform, type Plugin as EsbuildPlugin } from 'esbuild'
import { readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { brotliCompress, constants } from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))
const kicanvasEntries: Record<string, string> = {
  'virtual:kicanvas-extract': 'src/hurt/kicanvas/extract.ts',
}

const minifyCss: EsbuildPlugin = {
  name: 'kicanvas-css',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async ({ path }) => ({
      loader: 'text',
      contents: (await transform(await readFile(path), { loader: 'css', minify: true })).code,
    }))
  },
}

// KiCanvas relies on legacy decorators and text imports, so it is bundled with its own settings rather than Vite's.
function kicanvas(): Plugin {
  return {
    name: 'kicanvas',
    resolveId: (id) => (id in kicanvasEntries ? `\0${id}` : null),
    async load(id) {
      const entry = id.startsWith('\0') ? kicanvasEntries[id.slice(1)] : undefined
      if (!entry) return null
      const result = await build({
        absWorkingDir: root,
        entryPoints: [entry],
        tsconfig: 'src/hurt/kicanvas/tsconfig.json',
        bundle: true,
        write: false,
        metafile: true,
        format: 'esm',
        target: 'es2022',
        keepNames: true,
        loader: { '.js': 'ts', '.glsl': 'text', '.css': 'text', '.svg': 'text', '.kicad_wks': 'text' },
        define: { DEBUG: 'false' },
        plugins: [minifyCss],
      })
      for (const input of Object.keys(result.metafile.inputs)) this.addWatchFile(resolve(root, input))
      return result.outputFiles[0].text
    },
  }
}

const PRELOADED = 'src/hurt/viewers/model/ModelViewer.tsx'

// Most repositories people open have a model, so its lazy viewer is named in the HTML instead of being found some
// round trips later.
function preloadViewer(): Plugin {
  return {
    name: 'preload-viewer',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, { bundle, filename }) {
        if (!bundle || filename !== resolve(root, 'index.html')) return
        const chunks = Object.values(bundle).filter((file) => file.type === 'chunk')
        const scripts = new Set<string>()
        const styles = new Set<string>()
        const visit = (name: string) => {
          const chunk = chunks.find((c) => c.fileName === name)
          if (!chunk || scripts.has(name)) return
          scripts.add(name)
          chunk.viteMetadata?.importedCss.forEach((css) => styles.add(css))
          chunk.imports.forEach(visit)
        }
        const viewer = chunks.find((c) => c.facadeModuleId === resolve(root, PRELOADED))
        if (viewer) visit(viewer.fileName)
        const fresh = (name: string) => !html.includes(`/${name}"`)
        return [
          ...[...scripts].filter(fresh).map((name) => ({ rel: 'modulepreload', href: `/${name}` })),
          ...[...styles].filter(fresh).map((name) => ({ rel: 'preload', as: 'style', href: `/${name}` })),
        ].map((attrs) => ({ tag: 'link', attrs: { ...attrs, crossorigin: true }, injectTo: 'head' as const }))
      },
    },
  }
}

const COMPRESSIBLE = /\.(m?js|css|wasm|svg|ttf|otf|json)$/

// server/index.ts sends these as they are; brotli this strong is far too slow to do per request.
function precompress(): Plugin {
  return {
    name: 'precompress',
    apply: 'build',
    async writeBundle({ dir }, bundle) {
      const names = Object.keys(bundle).filter((name) => name.startsWith('assets/') && COMPRESSIBLE.test(name))
      await Promise.all(
        names.map(async (name) => {
          const file = resolve(dir!, name)
          const bytes = await readFile(file)
          const packed = await promisify(brotliCompress)(bytes, {
            params: {
              [constants.BROTLI_PARAM_LGWIN]: constants.BROTLI_MAX_WINDOW_BITS,
              [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
            },
          })
          if (packed.length < bytes.length * 0.95) await writeFile(`${file}.br`, packed)
        }),
      )
    },
  }
}

const THREE = /node_modules\/three\/build\//

export default defineConfig({
  plugins: [react(), kicanvas(), preloadViewer(), precompress()],
  server: {
    proxy: { '/api': `http://localhost:${process.env.PORT ?? 3000}` },
  },
  worker: {
    format: 'es',
    plugins: () => [kicanvas()],
  },
  build: {
    rollupOptions: {
      input: { main: resolve(root, 'index.html'), agent: resolve(root, 'agent.html') },
      output: {
        // Otherwise the model viewer ends up in the agent page's chunk, so opening a model loads and runs that page too.
        manualChunks: (id) => (THREE.test(id) ? 'three' : id.includes('/src/agent/') ? 'agent-page' : undefined),
        onlyExplicitManualChunks: true,
      },
    },
  },
})
