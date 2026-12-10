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
      name: 'myserver',
      url: 'http://127.0.0.1:1',
      enabled: true,
      refreshedAt: 0,
      models: [
        { id: 'qwen', alias: 'local-myserver-qwen', label: 'Local · myserver · qwen', description: 'ctx 1M', ctx: 1048576 },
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
    expect((await ui.find({ type: 'Button', key: 'open:myserver' }))?.text).toContain('myserver')
    expect(await ui.find({ type: 'Button', key: 'open:myserver' })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'add' })).toBeTruthy()
    // le détail s'ouvre sur un appui, avec ses modèles et ses actions
    await ui.press({ key: 'open:myserver' })
    expect(await ui.find({ type: 'Button', key: 'use:local-myserver-qwen' })).toBeTruthy()
    expect(await ui.find({ type: 'Button', key: 'toggle:myserver' })).toBeTruthy()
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
  await ui.press({ key: 'open:myserver' })
  await ui.press({ key: 'toggle:myserver' })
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
  await ui.press({ key: 'open:myserver' })
  await ui.press({ key: 'remove:myserver' })
  // Premier appui : rien n'est supprimé, le bouton change de libellé
  expect(saved).toBeUndefined()
  expect((await ui.find({ type: 'Button', key: 'remove:myserver' }))?.text).toMatch(/Confirmer/)
  await ui.press({ key: 'remove:myserver' })
  expect(saved?.endpoints?.length).toBe(0)
  await ui.unmount()
})
