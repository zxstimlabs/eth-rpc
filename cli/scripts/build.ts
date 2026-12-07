/**
 * Build zxrpc as one executable for this machine: dist/zxrpc.
 *
 *   bun run build      (then copy dist/zxrpc onto your PATH)
 */

/**
 * With DEV=true, Ink imports react-devtools-core, which would be resolved at
 * runtime from a node_modules in the current directory and connect to a local
 * websocket. Swapping Ink's devtools module for an empty one removes that path
 * (as in ethnym-cli's build).
 */
const noInkDevtools: Bun.BunPlugin = {
  name: 'no-ink-devtools',
  setup(build) {
    build.onResolve({ filter: /^\.\/devtools\.js$/ }, ({ importer }) =>
      /[\\/]node_modules[\\/]ink[\\/]/.test(importer) ? { path: 'ink-devtools', namespace: 'empty' } : undefined,
    )
    build.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'export {}', loader: 'js' }))
  },
}

const result = await Bun.build({
  entrypoints: ['src/index.ts'],
  compile: {
    outfile: 'dist/zxrpc',
    // Don't pick up .env or bunfig.toml from whatever directory it runs in.
    autoloadDotenv: false,
    autoloadBunfig: false,
  },
  minify: true,
  plugins: [noInkDevtools],
})

if (!result.success) {
  for (const log of result.logs) process.stderr.write(`${log.level}: ${log.message}\n`)
  process.exit(1)
}
process.stdout.write('built dist/zxrpc\n')
