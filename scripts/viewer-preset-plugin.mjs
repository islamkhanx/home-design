import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { projectRoot } from './blender-runtime.mjs'

const directory = path.join(projectRoot, '.artifacts/viewer-presets')
const script = path.join(projectRoot, 'scripts/compile-viewer-presets.mjs')

// A fresh process reads the latest TypeScript factories after a dev-server edit.
export async function compileViewerAssets() {
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-strip-types', script], {
      cwd: projectRoot,
      stdio: 'inherit',
    })
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      if (code === 0) resolve()
      else reject(new Error(`Viewer preset compilation stopped (${signal ?? code}).`))
    })
  })
  const manifest = await readFile(path.join(directory, 'catalog.json'))
  const { assets } = JSON.parse(manifest)
  if (!Array.isArray(assets) || !assets.every(name => typeof name === 'string' &&
      /^[a-z0-9][a-z0-9._-]*$/i.test(name) && name !== 'catalog.json'))
    throw new Error('Invalid viewer preset asset list')
  return { manifest, assets }
}

export function readPresetAsset(name) {
  return readFile(path.join(directory, name))
}

function isCompilerInput(file) {
  const relative = path.relative(projectRoot, file).split(path.sep).join('/')
  return relative === 'package-lock.json' || relative.startsWith('src/data/') || relative.startsWith('src/domain/') ||
    relative.startsWith('src/scene/') || relative.startsWith('public/textures/') || relative === 'src/review/home-profile.ts' ||
    ['compile-viewer-presets', 'pack-preset-scene', 'compile-preset-materials', 'rgba-png']
      .some(name => relative === `scripts/${name}.mjs`)
}

export function viewerPresetPlugin() {
  let building = false
  let prefix = '/presets/'
  let pending
  let published
  let generation = 0
  let publishedGeneration = -1
  const knownAssets = new Set()

  async function update() {
    while (publishedGeneration !== generation) {
      const target = generation
      pending ??= compileViewerAssets().then(result => {
        published = result
        for (const name of result.assets) knownAssets.add(name)
        publishedGeneration = target
      }).finally(() => { pending = undefined })
      await pending
    }
    return published
  }

  return {
    name: 'compiled-viewer-presets',
    configResolved(config) {
      building = config.command === 'build'
      prefix = `${config.base}presets/`
    },
    async buildStart() {
      if (building) await update()
    },
    async generateBundle() {
      if (!building) return
      const { manifest, assets } = await update()
      for (const name of assets)
        this.emitFile({ type: 'asset', fileName: 'presets/' + name, source: await readPresetAsset(name) })
      this.emitFile({ type: 'asset', fileName: 'presets/catalog.json', source: manifest })
    },
    async configureServer(server) {
      await update()
      const markDirty = file => { if (isCompilerInput(file)) generation++ }
      server.watcher.on('add', markDirty).on('unlink', markDirty).on('change', markDirty)
      server.middlewares.use(async (req, res, next) => {
        const url = (req.url ?? '').split('?', 1)[0]
        if (!url.startsWith(prefix)) return next()
        const name = url.slice(prefix.length)
        try {
          const { manifest } = await update()
          if (name !== 'catalog.json' && !knownAssets.has(name)) {
            res.statusCode = 404
            return res.end()
          }
          const data = name === 'catalog.json' ? manifest : await readPresetAsset(name)
          const mime = name.endsWith('.json') ? 'application/json' :
            name.endsWith('.png') ? 'image/png' : /\.jpe?g$/.test(name) ? 'image/jpeg' : 'application/octet-stream'
          res.setHeader('Content-Type', mime)
          res.setHeader('Content-Length', data.length)
          res.setHeader('Cache-Control', name === 'catalog.json' ? 'no-cache' : 'public, max-age=31536000, immutable')
          res.end(req.method === 'HEAD' ? undefined : data)
        } catch (error) { next(error) }
      })
    },
    async hotUpdate(ctx) {
      if (this.environment.name !== 'client' || !isCompilerInput(ctx.file)) return
      await update()
      ctx.server.ws.send({ type: 'full-reload' })
      return []
    },
  }
}
