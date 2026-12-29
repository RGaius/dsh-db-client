import { copyFileSync, mkdirSync } from 'node:fs'

mkdirSync('lib/web', { recursive: true })
for (const name of ['index.html', 'styles.css']) {
  copyFileSync(`src/web/${name}`, `lib/web/${name}`)
}
copyFileSync('node_modules/flatpickr/dist/flatpickr.min.css', 'lib/web/flatpickr.min.css')
console.log('[copy:web] lib/web/ ready')
