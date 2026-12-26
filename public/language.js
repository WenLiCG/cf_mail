const key = 'mail.language'
export let locale = 'en-US'
export const t = (en, zh) => locale === 'zh-CN' ? zh : en

// Capture only the original UI labels, before rendering any mail or user data.
// Updating the Text/Attr nodes preserves open controls, edits and attachments.
function staticLabels(template) {
  const pairs = []
  const walker = root => document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
  const page = walker(document.body)
  const translation = walker(template.content)
  function pair(en, zh) {
    if (en.nodeValue !== zh.nodeValue) pairs.push([en, en.nodeValue, zh.nodeValue])
  }
  while (translation.nextNode()) {
    const en = page.nextNode()
    const zh = translation.currentNode
    if (en?.nodeName !== zh.nodeName) throw new Error('Language template mismatch')
    if (en.nodeType === Node.TEXT_NODE) pair(en, zh)
    else for (const label of ['aria-label', 'title', 'placeholder', 'lang']) {
      if (en.hasAttribute(label)) pair(en.getAttributeNode(label), zh.getAttributeNode(label))
    }
  }
  template.remove()
  return pairs
}

export function setupLanguage(onChange) {
  const labels = staticLabels(document.getElementById('zhLabels'))
  function apply() {
    document.documentElement.lang = t('en', 'zh-CN')
    document.title = t('G60 Mail', 'G60 邮箱')
    for (const [node, en, zh] of labels) node.nodeValue = t(en, zh)
  }
  try {
    if (localStorage.getItem(key) === 'zh-CN') locale = 'zh-CN'
  } catch { /* Storage may be blocked in a private window. */ }
  apply()
  document.getElementById('language').onclick = () => {
    locale = t('zh-CN', 'en-US')
    try { localStorage.setItem(key, locale) } catch { /* Keep this tab usable. */ }
    apply()
    onChange()
  }
}
