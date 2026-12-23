#!/usr/bin/env bash
# 一键安装 dsh-advisor-orchestrator 宿主 Cordis 插件 + 两个 dsh-go native 插件。
# 用法： bash scripts/install-all.sh [profile]   （默认 web）
set -euo pipefail

REL_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROFILE="${1:-web}"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
DSH_BIN="${DSH_BIN:-dsh}"

command -v "$DSH_BIN" >/dev/null 2>&1 || { echo "找不到 dsh 命令（可用 DSH_BIN=... 指定）" >&2; exit 1; }
command -v node >/dev/null 2>&1 || { echo "找不到 node" >&2; exit 1; }

echo "==> DSH_HOME=$DSH_HOME profile=$PROFILE"

# 1) 复制两个 native 插件到 $DSH_HOME/dsh-go/plugins/（目录内没有运行时数据）
mkdir -p "$DSH_HOME/dsh-go/plugins"
rm -rf "$DSH_HOME/dsh-go/plugins/local-consultant" "$DSH_HOME/dsh-go/plugins/local-notebook"
cp -a "$REL_DIR/dsh-go-plugins/local-consultant" "$DSH_HOME/dsh-go/plugins/local-consultant"
cp -a "$REL_DIR/dsh-go-plugins/local-notebook" "$DSH_HOME/dsh-go/plugins/local-notebook"

# 2) 安装宿主 Cordis 插件（备份 profile、旧包名迁移、dsh plugin add link:、写入 bundle）
DSH_HOME="$DSH_HOME" DSH_BIN="$DSH_BIN" node "$REL_DIR/dsh-advisor-orchestrator/scripts/install.mjs" \
  --home "$DSH_HOME" --profile "$PROFILE" --plugin "$REL_DIR/dsh-advisor-orchestrator"

# 3) 安装两个 native 插件依赖
DSH_HOME="$DSH_HOME" "$DSH_BIN" plugin --profile "$PROFILE" add "$DSH_HOME/dsh-go/plugins/local-consultant"
DSH_HOME="$DSH_HOME" "$DSH_BIN" plugin --profile "$PROFILE" add "$DSH_HOME/dsh-go/plugins/local-notebook"

# 4) 确保三个 bundle 都在 dsh.profile.bundles
node - "$DSH_HOME" "$PROFILE" <<'NODE'
const fs = require('fs')
const path = require('path')
const home = process.argv[2]
const profile = process.argv[3]
const file = path.join(home, 'profiles', profile, 'package.json')
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
pkg.dsh = pkg.dsh || {}
pkg.dsh.profile = pkg.dsh.profile || {}
pkg.dsh.profile.bundles = pkg.dsh.profile.bundles || []
const names = ['dsh-advisor-orchestrator', 'local-consultant', 'local-notebook']
for (const name of names) {
  if (!pkg.dsh.profile.bundles.includes(name)) pkg.dsh.profile.bundles.push(name)
}
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
console.log('bundles:', pkg.dsh.profile.bundles.filter((n) => names.includes(n)).join(', '))
NODE

echo "==> 安装完成。请重启 DSH 引擎（App：设置 → 引擎 → 重启引擎），再刷新网页 / 重连 App。"
echo "    校验： DSH_HOME=$DSH_HOME dsh --profile $PROFILE --dump-config | grep -E 'dsh-advisor-orchestrator|local-consultant|local-notebook|maxActiveSubagents'"
