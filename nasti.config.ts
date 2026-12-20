import { defineConfig, tanstackStart } from '@nasti-toolchain/nasti'
import { createTheme, themePresets, zixiaoDarkColors } from '@zixiao-labs/ui-kits-react/theme'
import { readFile, readdir } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { gzipSync } from 'node:zlib'

// Generate all palettes once, in the cacheable stylesheet rather than in every HTML response
// and again during hydration. The selected component style still owns the shape tokens.
const paletteCss = Object.entries(themePresets)
  .flatMap(([name, preset]) =>
    (['light', 'dark'] as const).map((mode) => {
      const tokens = createTheme(
        { ...preset, darkColors: name === 'zixiao' ? zixiaoDarkColors : undefined },
        mode === 'dark',
      )
      const colors = Object.entries(tokens)
        .filter(([key]) => !key.startsWith('--zx-radius'))
        .map(([key, value]) => `${key}:${value}`)
        .join(';')
      return `:root[data-portal-palette="${name}"][data-zx-color-mode="${mode}"]{${colors}}`
    }),
  )
  .join('\n')

export default defineConfig({
  framework: 'react',
  plugins: [
    tanstackStart(),
    {
      name: 'portal:palettes',
      resolveId(source) {
        if (source === 'virtual:portal-palettes.css') return '\0' + source
      },
      load(id) {
        if (id === '\0virtual:portal-palettes.css') return paletteCss
      },
    },
    {
      // Start preloads the entry only. Inline Chunks can turn it into a small wrapper,
      // so also preload its static imports without fetching any lazy routes.
      name: 'portal:module-preloads',
      apply: 'build',
      afterBuildApp({ client }, _api, app) {
        const imports = new Set(client.output.find((file) => file.isEntry)?.imports)
        for (const file of imports) {
          for (const dependency of client.chunks?.[file]?.imports ?? []) imports.add(dependency)
        }
        app.emitFile({
          type: 'asset',
          fileName: 'modulepreload.txt',
          source: [...imports]
            .map((file) => `<${app.resolvePublicPath('client', file)}>; rel=modulepreload`)
            .join(', '),
        })
      },
    },
    {
      // Nasti serves public/ in dev, but its Start build does not copy it into dist/client.
      name: 'portal:public-assets',
      apply: 'build',
      async generateBundle() {
        if (this.environment.name !== 'client') return
        const directory = join(this.environment.config.root, 'public')
        for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
          if (!entry.isFile()) continue
          const path = join(entry.parentPath, entry.name)
          this.emitFile({
            type: 'asset',
            fileName: relative(directory, path).split(sep).join('/'),
            source: await readFile(path),
          })
        }
      },
    },
    {
      name: 'portal:precompress-assets',
      apply: 'build',
      generateBundle: {
        order: 'post',
        handler(_options, bundle) {
          if (this.environment.name !== 'client' || !bundle) return
          for (const [fileName, item] of Object.entries(bundle)) {
            if (!/^assets\/.+\.(?:js|css|svg)$/.test(fileName) || !item || typeof item !== 'object')
              continue
            const source = 'code' in item ? item.code : 'source' in item ? item.source : undefined
            if (typeof source !== 'string' && !(source instanceof Uint8Array)) continue
            if (Buffer.byteLength(source) < 1024) continue
            this.emitFile({ type: 'asset', fileName: `${fileName}.gz`, source: gzipSync(source) })
          }
        },
      },
    },
  ],
  // Start's unbundled dev graph uses different asset URLs from SSR. Serve the compiled graph.
  server: { host: 'localhost', port: 3000, hmr: false },
  environments: {
    client: {
      build: {
        rolldownOptions: {
          preserveEntrySignatures: 'exports-only',
          // The browser only reads preset names and swatches, not the HCT palette generator.
          treeshake: {
            moduleSideEffects: [
              { test: /[/\\]@material[/\\]material-color-utilities[/\\]/, sideEffects: false },
            ],
          },
          output: {
            codeSplitting: {
              // Group only the UI entry. Glass and WebGPU effects must stay lazy.
              groups: [
                { name: 'ui', test: /[/\\]@zixiao-labs[/\\]ui-kits-react[/\\]dist[/\\]index\.js$/ },
              ],
              // Also fold the shared passkey helpers into login/account, not the entry.
              inlineChunks: { maxSize: 32 * 1024 },
            },
          },
        },
      },
    },
    ssr: {
      build: {
        rolldownOptions: {
          // Nasti also inherits the client build options here. Keep Start's server entry intact.
          preserveEntrySignatures: 'strict',
          output: { codeSplitting: true },
          external: [
            /^@modelcontextprotocol\/sdk\//,
            '@redis/client',
            '@simplewebauthn/server',
            'jose',
            'nodemailer',
            'pg',
            'rehype-parse',
            'rehype-raw',
            'rehype-sanitize',
            'rehype-stringify',
            'remark-gfm',
            'remark-mdx',
            'remark-parse',
            'remark-rehype',
            'unified',
            'zod',
          ],
        },
      },
    },
  },
})
