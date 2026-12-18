import react from '@vitejs/plugin-react-swc'
import { build, transform, type Plugin as EsbuildPlugin } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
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

export default defineConfig({
  plugins: [react(), kicanvas()],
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
    },
  },
})
