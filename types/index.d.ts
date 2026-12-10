export type Menu = {
  // list : la liste des serveurs ; add : le champ pour saisir une URL
  mode: 'list' | 'detail' | 'add'
  // serveur ouvert dans le detail
  sel: string
  // derniere reponse d'une action, affichee sous la liste
  msg: string
  // nom du serveur dont la suppression attend une confirmation
  confirm: string
  // compteur pour redessiner le panneau apres un changement du stockage
  tick: number
}

declare module 'claude-code' {
  interface PluginState {
    'switchyard-model-claude': { menu: Shaped<Menu> }
  }
}
