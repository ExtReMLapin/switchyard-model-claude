export type Menu = {
  // list: the server list; detail: one server; add: the URL field
  mode: 'list' | 'detail' | 'add'
  // server open in the detail view
  sel: string
  // last answer of an action, shown under the list
  msg: string
  // name of the server whose removal awaits confirmation
  confirm: string
  // counter that redraws the pane after a storage change
  tick: number
}

declare module 'claude-code' {
  interface PluginState {
    'switchyard-model-claude': { menu: Shaped<Menu> }
  }
}
