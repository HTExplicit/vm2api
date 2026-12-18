import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Compile a fixture with the checkout's production JSX, styles and pinned web dependencies. */
export async function buildUiFixture(web, entry) {
  const require = createRequire(path.join(web, 'package.json'))
  const localModule = (name) => import(pathToFileURL(require.resolve(name)).href)
  const { build } = await localModule('vite')
  const { default: react } = await localModule('@vitejs/plugin-react')
  const { default: tailwind } = await localModule('@tailwindcss/vite')
  const bundle = await build({
    configFile: false,
    root: web,
    logLevel: 'silent',
    plugins: [react(), tailwind()],
    resolve: {
      alias: { '@': path.join(web, 'src') },
      dedupe: ['react', 'react-dom', '@tanstack/react-query', '@tanstack/react-router'],
    },
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      write: false,
      lib: { entry, formats: ['es'], fileName: 'fixture' },
      rolldownOptions: { output: { codeSplitting: false } },
    },
  })
  const [{ output }] = Array.isArray(bundle) ? bundle : [bundle]
  return {
    js: output.find((item) => item.type === 'chunk' && item.isEntry).code,
    css: output.find((item) => item.fileName.endsWith('.css')).source,
  }
}
