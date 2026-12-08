// Copies the API contract (single source of truth) from the backend into the app.
//   npm run sync:contract
import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, '..', 'mintlens-api', 'src', 'contract.ts')
const target = join(root, 'src', 'lib', 'api', 'contract.ts')

if (!existsSync(source)) {
  console.error(`Backend contract not found at ${source}`)
  process.exit(1)
}
copyFileSync(source, target)
const banner = '// GENERATED — do not edit. Source: mintlens-api/src/contract.ts (run `npm run sync:contract`).\n'
writeFileSync(target, banner + readFileSync(target, 'utf8'))
console.log('contract.ts synced')
