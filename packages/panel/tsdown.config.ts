/**
 * Browser half build.
 *
 * The server half compiles with `tsc -b` into one ESM file per source.
 * DSH's client module system does not consume that shape: it serves exactly one
 * bundled file per package (`exports["./client"]`), wrapped in a
 * `window.__ModuleLoader__.load({...})` envelope. So the client half needs its
 * own bundler, and this is it — one entry, one file, everything React-shaped
 * left external because the shell already has it.
 *
 * @module @super110/panel/tsdown.config
 */

import { defineConfig, type UserConfig } from 'tsdown'

/** Must equal the package name: the module loader keys entries by it. */
const CLIENT_ID = '@super110/panel'

/** Provided by the app shell; bundling a second copy breaks hooks and slots. */
const CLIENT_EXTERNALS = [
  'react',
  'react-dom',
  'react/jsx-runtime',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-slots/client',
  '@deepseek-ai/dsh-client-ui-renderer',
  '@deepseek-ai/dsh-client-ui-renderer/client',
  '@deepseek-ai/dsh-client-locale',
  '@deepseek-ai/dsh-client-locale/client',
]

const clientConfig: UserConfig = {
  entry: { client: 'src/client/index.tsx' },
  outDir: 'lib',
  format: ['cjs'],
  platform: 'browser',
  target: 'es2022',
  dts: false,
  sourcemap: true,
  clean: false,
  external: CLIENT_EXTERNALS,
  noExternal: (id: string) => (CLIENT_EXTERNALS.includes(id) ? undefined : true),
  define: {
    'process.env.NODE_ENV': JSON.stringify(process.env['NODE_ENV'] ?? 'production'),
  },
  outputOptions: {
    entryFileNames: 'client.js',
    banner: 'window.__ModuleLoader__.load({ id: ' + JSON.stringify(CLIENT_ID) + ', factory: (require) => {',
    footer: 'return module.exports; } });',
    intro: 'var module = { exports: {} }; var exports = module.exports;',
  },
}

export default defineConfig([clientConfig])
