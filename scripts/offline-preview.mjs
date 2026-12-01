import { createHash, randomUUID } from 'node:crypto'
import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { createWriteStream } from 'node:fs'
import { readFile, rename, rm } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import path from 'node:path'
import { projectRoot } from './blender-runtime.mjs'
import { compileViewerAssets, readPresetAsset } from './viewer-preset-plugin.mjs'
const out = path.join(projectRoot, '.artifacts/offline')
const presets = await compileViewerAssets()
const textureDirectory = path.join(projectRoot, 'public/textures/laparet-noa')
const manifest = JSON.parse(await readFile(path.join(textureDirectory, 'sources.json'), 'utf8'))
const embeddedTextures = {}
for (const entry of manifest.images) {
  if (!/^[a-z-]+\.jpg$/.test(entry.file)) throw new Error('Invalid texture filename')
  const photo = await readFile(path.join(textureDirectory, entry.file)).catch(error => {
    if (error.code !== 'ENOENT') throw error
    console.warn(`Missing ${entry.file}. Run npm run textures:fetch to include its photo in the offline viewer.`)
  })
  if (!photo) continue
  if (createHash('sha256').update(photo).digest('hex') !== entry.sha256)
    throw new Error(`Unexpected photo for ${entry.file}. Run npm run textures:fetch to restore it.`)
  embeddedTextures[`/textures/laparet-noa/${entry.file}`] = `data:image/jpeg;base64,${photo.toString('base64')}`
}
await build({
  configFile: false,
  root: projectRoot,
  plugins: [vue()],
  base: './',
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
    __HOME_EMBEDDED_TEXTURES__: JSON.stringify(embeddedTextures),
  },
  build: {
    outDir: out,
    emptyOutDir: true,
    cssCodeSplit: false,
    lib: {
      entry: path.join(projectRoot, 'src/main.ts'),
      name: 'HomeDesign',
      formats: ['iife'],
      fileName: () => 'viewer.js',
    },
    rollupOptions: { output: { inlineDynamicImports: true } },
    chunkSizeWarningLimit: 3000,
  },
})
async function* offlineHtml() {
  yield '<!doctype html><html lang="ru"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Home Design · Просмотр</title><style>'
  yield await readFile(path.join(out, 'home-design.css'), 'utf8')
  yield '</style></head><body><div id="app"></div>'
  // Keep heavy binary data outside executable JS. Only the selected preset is decoded.
  const names = ['catalog.json', ...presets.assets]
  for (const name of names) {
    const bytes = name === 'catalog.json' ? presets.manifest : await readPresetAsset(name)
    yield `<script type="application/octet-stream" id="preset-${name}">${bytes.toString('base64')}</script>`
  }
  yield '<script>globalThis.__HOME_EMBEDDED_PRESETS__=Object.create(null);'
  yield `for(const name of ${JSON.stringify(names)})Object.defineProperty(globalThis.__HOME_EMBEDDED_PRESETS__,name,{get:()=>document.getElementById('preset-'+name).textContent});</script><script>`
  const js = await readFile(path.join(out, 'viewer.js'), 'utf8')
  yield js.replaceAll('</script', '<\\/script')
  yield '</script></body></html>'
}
const output = path.join(out, 'home-design-preview.html')
const temporary = output + '.' + randomUUID() + '.tmp'
try {
  await pipeline(offlineHtml(), createWriteStream(temporary))
  await rename(temporary, output)
} finally {
  await rm(temporary, { force: true })
}
console.log(output)
