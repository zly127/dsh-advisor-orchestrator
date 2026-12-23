import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const home = resolve(arg('home', process.env.DSH_HOME || join(homedir(), '.dsh')))
const profile = arg('profile', 'web')
const pluginDir = resolve(arg('plugin', resolve(import.meta.dirname, '..')))
const profileDir = join(home, 'profiles', profile)
if (!existsSync(profileDir)) throw new Error(`profile not found: ${profileDir}`)

const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const backup = join(home, 'backup', `dsh-advisor-orchestrator-${stamp}`)
mkdirSync(backup, { recursive: true })
for (const name of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'cordis.yml']) {
  const from = join(profileDir, name)
  if (existsSync(from)) cpSync(from, join(backup, name))
}
console.log(`backup: ${backup}`)

// 从旧包名 dsh-consultant 迁移：先清理 profile 里的旧依赖/旧 bundle 名，
// 再让 dsh plugin add 写新包名与锁文件，避免新旧两个包同时被 profile 加载。
const pkgPath = join(profileDir, 'package.json')
try {
  const legacy = JSON.parse(readFileSync(pkgPath, 'utf8'))
  let touched = false
  if (legacy.dependencies && 'dsh-consultant' in legacy.dependencies) {
    delete legacy.dependencies['dsh-consultant']
    touched = true
  }
  const legacyBundles = legacy.dsh?.profile?.bundles
  if (Array.isArray(legacyBundles) && legacyBundles.includes('dsh-consultant')) {
    legacy.dsh.profile.bundles = legacyBundles.map(name =>
      name === 'dsh-consultant' ? 'dsh-advisor-orchestrator' : name)
    touched = true
  }
  if (touched) {
    writeFileSync(pkgPath, JSON.stringify(legacy, null, 2) + '\n', 'utf8')
    console.log('migrated legacy package name: dsh-consultant -> dsh-advisor-orchestrator')
  }
} catch (error) {
  console.warn('legacy name migration skipped:', error.message)
}

execFileSync(process.env.DSH_BIN || 'dsh', ['plugin', '--profile', profile, 'add', `link:${pluginDir}`], {
  env: { ...process.env, DSH_HOME: home },
  stdio: 'inherit',
})

const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
pkg.dsh ??= {}
pkg.dsh.profile ??= {}
pkg.dsh.profile.bundles ??= []
if (!pkg.dsh.profile.bundles.includes('dsh-advisor-orchestrator')) pkg.dsh.profile.bundles.push('dsh-advisor-orchestrator')
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
console.log('bundle added: dsh-advisor-orchestrator')
console.log('restart DSH / refresh the page to activate the plugin.')
