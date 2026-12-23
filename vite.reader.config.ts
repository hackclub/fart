import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'

const root = fileURLToPath(new URL('.', import.meta.url))

// The server reads STEP, IGES and BREP with the native step2mesh instead of the browser's wasm.
const nativeOcct: Plugin = {
  name: 'native-occt',
  enforce: 'pre',
  resolveId(id) {
    if (id.endsWith('/occt-import-js.js')) return resolve(root, 'src/reader/occt.ts')
    if (id.endsWith('/occt-import-js.wasm?url')) return '\0no-wasm'
  },
  load: (id) => (id === '\0no-wasm' ? 'export default "data:,"' : null),
}

export default defineConfig({
  plugins: [nativeOcct],
  publicDir: false,
  ssr: { noExternal: true },
  build: {
    ssr: resolve(root, 'src/reader/main.ts'),
    outDir: 'reader',
    target: 'node24',
    rollupOptions: { output: { entryFileNames: 'main.js', inlineDynamicImports: true } },
  },
})
