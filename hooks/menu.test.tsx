import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'switchyard-model-claude',
  component: 'Pane',
  requestId: 'endpoints',
  props: {
    title: 'Serveurs locaux',
    isFocused: true,
    bodyColumns: 80,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 20 },
    view: {},
  },
} as const

const seeded = {
  endpoints: [
    {
      name: 'basalt',
      url: 'http://127.0.0.1:1',
      enabled: true,
      refreshedAt: 0,
      models: [
        { id: 'qwen', alias: 'local-basalt-qwen', label: 'Local · basalt · qwen', description: 'ctx 1M', ctx: 1048576 },
      ],
    },
  ],
  prefs: { captureBackground: true, webSearchModel: 'claude-haiku-5-5' },
}

for (const surface of ['terminal', 'desktop'] as const) {
  test('le panneau liste les serveurs et leurs modèles (' + surface + ')', async ($, on) => {
    on('store.get', () => ({ value: seeded }))
    on('session.model', () => ({ value: 'claude-sonnet-5-5' }))
    on('clock.now', () => ({ value: 1000 }))

    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Button', key: 'open:basalt' }))?.text).toContain('basalt')
    expect(await ui.find({ type: 'Button', key: 'open:basalt' })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'add' })).toBeTruthy()
    // le détail s'ouvre sur un appui, avec ses modèles et ses actions
    await ui.press({ key: 'open:basalt' })
    expect(await ui.find({ type: 'Button', key: 'use:local-basalt-qwen' })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'toggle:basalt' })).toBeTruthy()
    await ui.unmount()
  })
}

test('désactiver un serveur écrit dans le stockage', async ($, on) => {
  let saved: any
  on('store.get', () => ({ value: saved ?? seeded }))
  on('store.set', (_, e: any) => {
    if (e.key === 'state') saved = e.value
    return { value: undefined }
  })
  on('session.model', () => ({ value: 'claude-sonnet-5-5' }))
  on('clock.now', () => ({ value: 1000 }))
  on('settings.read', () => ({ value: {} }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open:basalt' })
  await ui.press({ key: 'toggle:basalt' })
  expect(saved?.endpoints?.[0]?.enabled).toBe(false)
  await ui.unmount()
})

test('supprimer demande une confirmation', async ($, on) => {
  let saved: any
  on('store.get', () => ({ value: saved ?? seeded }))
  on('store.set', (_, e: any) => {
    if (e.key === 'state') saved = e.value
    return { value: undefined }
  })
  on('session.model', () => ({ value: 'claude-sonnet-5-5' }))
  on('clock.now', () => ({ value: 1000 }))
  on('settings.read', () => ({ value: {} }))

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  await ui.press({ key: 'open:basalt' })
  await ui.press({ key: 'remove:basalt' })
  // Premier appui : rien n'est supprimé, le bouton change de libellé
  expect(saved).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'remove:basalt' }))?.text).toMatch(/Confirmer/)
  await ui.press({ key: 'remove:basalt' })
  expect(saved?.endpoints?.length).toBe(0)
  await ui.unmount()
})
