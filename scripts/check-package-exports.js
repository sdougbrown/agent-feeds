import fs from 'node:fs'
import path from 'node:path'

function collectExportPaths(value, prefix, out) {
  if (typeof value === 'string') {
    if (value.startsWith('./')) {
      out.push({ field: prefix, relPath: value })
    }
    return
  }
  if (!value || typeof value !== 'object') return
  for (const [key, entry] of Object.entries(value)) {
    const next = key.startsWith('.') || key.includes('/') ? `${prefix}[${JSON.stringify(key)}]` : `${prefix}.${key}`
    collectExportPaths(entry, next, out)
  }
}

function collectDeclaredEntrypoints(pkg) {
  const entrypoints = []
  if (typeof pkg.main === 'string') {
    entrypoints.push({ field: 'main', relPath: pkg.main })
  }
  if (typeof pkg.types === 'string') {
    entrypoints.push({ field: 'types', relPath: pkg.types })
  }
  if (typeof pkg.bin === 'string') {
    entrypoints.push({ field: 'bin', relPath: pkg.bin })
  } else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const [name, relPath] of Object.entries(pkg.bin)) {
      if (typeof relPath === 'string') {
        entrypoints.push({ field: `bin.${name}`, relPath })
      }
    }
  }
  if (pkg.exports !== undefined) {
    collectExportPaths(pkg.exports, 'exports', entrypoints)
  }
  return entrypoints
}

const packagesDir = path.resolve(import.meta.dirname, '..', 'packages')
const missing = []
let checked = 0

for (const dir of fs.readdirSync(packagesDir).sort()) {
  const pkgDir = path.join(packagesDir, dir)
  const pkgJsonPath = path.join(pkgDir, 'package.json')
  if (!fs.existsSync(pkgJsonPath)) continue

  const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
  const entrypoints = collectDeclaredEntrypoints(pkg)

  for (const { field, relPath } of entrypoints) {
    checked += 1
    const fullPath = path.resolve(pkgDir, relPath)
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      missing.push(`${pkg.name}: ${field} -> ${relPath}`)
    }
  }
}

if (missing.length > 0) {
  process.stderr.write(
    `Missing built package entrypoints:\n${missing.map((line) => `  - ${line}`).join('\n')}\n`,
  )
  process.exit(1)
}

process.stdout.write(`Verified ${checked} package entrypoints.\n`)
