// Only the English page is active. Its Chinese counterpart is inert, so the
// client can switch static labels without replacing the actual form controls.
export function renderPage(source) {
  const markup = /\{\{([^{}|]+)\|([^{}|]+)\}\}/g
  const english = source.replace(markup, '$1')
  const body = source.split('<body>')[1].split('</body>')[0]
  if (/\{\{|\}\}/.test(english)) throw new Error('Incomplete bilingual label in index.html')
  const chinese = body.replace(markup, '$2')
  return english.replace('</body>', () => '<template id="zhLabels">' + chinese + '</template></body>')
}
