import { mkdirSync, writeFileSync } from 'node:fs'
import { build } from 'esbuild'

const result = await build({
  entryPoints: ['src/client/index.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'es2022',
  write: false,
  external: ['react'],
  jsx: 'transform',
  jsxFactory: 'React.createElement',
  jsxFragment: 'React.Fragment',
  legalComments: 'none',
})

// DSH client-modules loads each plugin bundle as a lazy CJS factory on window.__ModuleLoader__.
const body = result.outputFiles[0].text
const wrapped = [
  'window.__ModuleLoader__.load({',
  '  id: "dsh-db-client",',
  '  factory: function (require) {',
  '    var module = { exports: {} };',
  '    var exports = module.exports;',
  body,
  '    return module.exports;',
  '  }',
  '});',
  '',
].join('\n')

mkdirSync('lib', { recursive: true })
writeFileSync('lib/client.js', wrapped, 'utf8')
console.log('[build:client] lib/client.js', wrapped.length, 'bytes')
