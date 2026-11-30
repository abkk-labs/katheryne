// 构建：界面脚本内联进 HTML，再把各版本入口打成不依赖 node_modules 的单文件。
// 产物提交进仓库，用户装插件时不用自己构建。

import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '..')

async function buildPanel() {
  const result = await build({
    entryPoints: [join(here, 'ui/app.js')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    write: false,
    legalComments: 'none',
  })
  const script = result.outputFiles[0].text.replace(/<\/script/gi, '<\\/script')
  const template = await readFile(join(here, 'ui/panel.html'), 'utf8')
  const html = template.replace('<!--APP-->', () => `<script type="module">${script}</script>`)
  await mkdir(join(here, 'dist'), { recursive: true })
  await writeFile(join(here, 'dist/panel.html'), html)
  return html.length
}

const NODE_BANNER = [
  '// 由 mcp/build.mjs 生成，不要手改；源码在 mcp/src 和各版本的 src/。',
  "import { createRequire as __katheryneCreateRequire } from 'node:module';",
  'const require = __katheryneCreateRequire(import.meta.url);',
].join('\n')

async function buildNode(entry, outfile) {
  await build({
    entryPoints: [join(repo, entry)],
    outfile: join(repo, outfile),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    loader: { '.html': 'text' },
    banner: { js: NODE_BANNER },
    minify: true,
    legalComments: 'none',
    logLevel: 'warning',
  })
}

const panelSize = await buildPanel()
await buildNode('claude-desktop/src/main.js', 'claude-desktop/server/index.js')
await buildNode('codex/src/main.js', 'codex/plugin/server/index.js')
await buildNode('codex/src/hook.js', 'codex/plugin/hooks/katheryne-hook.js')
console.log(`界面 ${Math.round(panelSize / 1024)} KB；已生成 claude-desktop/server、codex/plugin/server、codex/plugin/hooks`)
