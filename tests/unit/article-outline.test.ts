import { expect, test } from '@lightning-js/lightning'
import { articleOutline } from '../../src/server/article-outline'

test('the outline keeps authored anchors and generates distinct links for repeated headings', () => {
  const { html, sections } = articleOutline(
    '<h2 id="doc-intro">Welcome</h2><h2>快速开始</h2><h3>快速<code>开始</code></h3>' +
      '<p id="section-快速开始">Already used</p><h2 id="doc-intro">Welcome</h2><h2> </h2>',
  )
  expect(sections).toEqual([
    { id: 'doc-intro', title: 'Welcome', level: 2 },
    { id: 'section-快速开始-2', title: '快速开始', level: 2 },
    { id: 'section-快速开始-3', title: '快速开始', level: 3 },
    { id: 'section-welcome', title: 'Welcome', level: 2 },
  ])
  for (const { id } of sections) expect(html).toContain(`id="${id}"`)
  expect(html).toContain('<p id="section-快速开始">Already used</p>')
})

test('wide content gets a keyboard scroll target without changing its table or code semantics', () => {
  const { html, sections } = articleOutline(
    '<pre><code>pnpm install</code></pre>' +
      '<table><tbody><tr><td>Value</td></tr></tbody></table>',
  )
  expect(sections).toEqual([])
  expect(html).toContain('<pre tabindex="0"><code>pnpm install</code></pre>')
  expect(html).toContain('<div class="doc-table" tabindex="0"><table>')
})
