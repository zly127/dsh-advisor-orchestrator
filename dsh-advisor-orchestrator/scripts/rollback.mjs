import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const args = process.argv.slice(2)
function arg(name, fallback) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback
}
const home = resolve(arg('home', process.env.DSH_HOME || join(homedir(), '.dsh')))
const profile = arg('profile', 'web')
const profileDir = join(home, 'profiles', profile)
const backup = arg('backup', '')
if (!backup) throw new Error('用法: node scripts/rollback.mjs --home <DSH_HOME> --profile web --backup <备份目录>')
if (!existsSync(join(backup, 'package.json'))) throw new Error(`备份中缺少 package.json: ${backup}`)

for (const name of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'cordis.yml']) {
  const from = join(backup, name)
  if (existsSync(from)) cpSync(from, join(profileDir, name))
}
// 只移除本插件依赖与 bundle 声明，保留其它插件和用户数据。
try {
  const pkgPath = join(profileDir, 'package.json')
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  if (pkg.dependencies) delete pkg.dependencies['dsh-advisor-orchestrator']
  const bundles = pkg.dsh?.profile?.bundles
  if (Array.isArray(bundles)) pkg.dsh.profile.bundles = bundles.filter(name => name !== 'dsh-advisor-orchestrator')
  writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
} catch (error) {
  console.warn('package.json 清理跳过:', error.message)
}
console.log('restored profile files from', backup)
console.log('~/.dsh/consultant 数据保留；确认不需要后可手动删除。重启 DSH 后生效。')
