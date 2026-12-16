export const DEFAULT_SETTINGS = Object.freeze({
  displayMode: 'both',
  autofillEnabled: true,
  showLocalBookmarks: true,
  bookmarkSource: false,
})

export function normalizeSettings(value) {
  const source = value && typeof value === 'object' ? value : {}
  const displayMode =
    source.displayMode === 'newtab' || source.displayMode === 'bar' || source.displayMode === 'both'
      ? source.displayMode
      : 'both'
  return {
    displayMode,
    autofillEnabled:
      typeof source.autofillEnabled === 'boolean' ? source.autofillEnabled : true,
    showLocalBookmarks:
      typeof source.showLocalBookmarks === 'boolean' ? source.showLocalBookmarks : true,
    // 客户端管理里的「本地书签源」开关；旧账号密码 token/全局设置没有该字段 → 视为 false。
    bookmarkSource: source.bookmarkSource === true,
  }
}
