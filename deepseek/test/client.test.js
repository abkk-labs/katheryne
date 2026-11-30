/**
 * Client 模块冒烟测试：不渲染 React，只确认 slot / tab 注册和 apply 不崩。
 */

import assert from 'node:assert/strict'
import test from 'node:test'

test('client 模块注册右侧栏 tab、面板内容和输入框横条', async t => {
  let captured
  globalThis.window = {
    __ModuleLoader__: {
      load(options) { captured = options },
    },
  }
  t.after(() => { delete globalThis.window })

  await import('../client.js')
  assert.ok(captured, '应该调用 window.__ModuleLoader__.load')
  assert.equal(captured.id, '@local/katheryne-dsh')

  const React = {
    createElement() { return null },
    Fragment: Symbol('Fragment'),
    useState() { return [undefined, () => {}] },
    useEffect() {},
  }
  const plugin = captured.factory(name => (name === 'react' ? React : {}))
  assert.deepEqual(plugin.inject, ['slots', 'sidebarRight', 'sidebarRightTabs'])

  const disposers = []
  const registered = []
  let tabDefinition
  const ctx = {
    effect(callback) {
      const dispose = callback()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose
    },
    slots: {
      inject(_key, callback) {
        const dispose = callback()
        if (typeof dispose === 'function') disposers.push(dispose)
        return dispose
      },
      register(options, component) {
        registered.push({ options, component })
        return () => {}
      },
    },
    sidebarRightTabs: {
      register(definition) {
        tabDefinition = definition
        return () => {}
      },
    },
    sidebarRight: {
      openTab() {},
    },
    get() { return undefined },
  }

  plugin.apply(ctx)

  assert.equal(tabDefinition.kind, 'katheryne')
  assert.equal(tabDefinition.title(), 'Katheryne')
  assert.equal(tabDefinition.guide[0].id, 'katheryne')
  assert.equal(tabDefinition.guide[0].order, 20)

  const panel = registered.find(entry => entry.options.name === 'sidebar.right.pane.tab')
  const band = registered.find(entry => entry.options.name === 'conversation.input.dock')
  assert.ok(panel, '应该注册 sidebar.right.pane.tab')
  assert.equal(panel.options.key, '@local/katheryne-dsh')
  assert.equal(typeof panel.component, 'function')
  assert.ok(band, '应该注册 conversation.input.dock')
  assert.equal(band.options.id, 'katheryne-band')
  assert.equal(typeof band.component, 'function')

  // 清理轮询和注册。
  for (const dispose of disposers) dispose()
})
