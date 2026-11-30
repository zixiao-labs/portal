import rehypeParse from 'rehype-parse'
import rehypeStringify from 'rehype-stringify'
import { unified } from 'unified'

export type ArticleSection = { id: string; title: string; level: 2 | 3 }

const markup = unified().use(rehypeParse, { fragment: true }).use(rehypeStringify).freeze()
type Root = ReturnType<typeof markup.parse>
type Element = Extract<Root['children'][number], { type: 'element' }>

function* elements(parent: Root | Element): Generator<[Element, Root | Element, number]> {
  for (const [index, child] of parent.children.entries()) {
    if (child.type !== 'element') continue
    yield [child, parent, index]
    yield* elements(child)
  }
}

function headingText(element: Element): string {
  return element.children
    .map((node) =>
      node.type === 'text' ? node.value : node.type === 'element' ? headingText(node) : '',
    )
    .join('')
}

// Work on already-sanitized publication HTML so previously published articles get
// a directory too, without changing their stored markup or requiring a republish.
export function articleOutline(html: string) {
  const tree = markup.parse(html)
  const targets = new Map<string, Element | null>([['main', null]])
  const headings: Element[] = []
  let changed = false
  for (const [element, parent, index] of elements(tree)) {
    const { id, name } = element.properties
    for (const target of [id, name]) {
      if (typeof target === 'string' && target && !targets.has(target)) targets.set(target, element)
    }
    if (element.tagName === 'h2' || element.tagName === 'h3') headings.push(element)
    // Keep the table element in the accessibility tree and make wide data and
    // code scrollable with a keyboard without widening the page.
    if (element.tagName === 'table') {
      parent.children[index] = {
        type: 'element',
        tagName: 'div',
        properties: { className: ['doc-table'], tabIndex: 0 },
        children: [element],
      }
      changed = true
    } else if (element.tagName === 'pre') {
      element.properties.tabIndex = 0
      changed = true
    }
  }

  const sections: ArticleSection[] = []
  const suffixes = new Map<string, number>()
  for (const heading of headings) {
    const title = headingText(heading).replace(/\s+/g, ' ').trim()
    if (!title) continue
    let id = heading.properties.id
    if (typeof id !== 'string' || targets.get(id) !== heading) {
      const slug = title
        .normalize('NFC')
        .toLowerCase()
        .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
        .slice(0, 64)
        .toWellFormed()
        .replace(/^-|-$/g, '')
      const base = `section-${slug || 'heading'}`
      id = base
      let suffix = suffixes.get(base) ?? 2
      while (targets.has(id)) id = `${base}-${suffix++}`
      suffixes.set(base, suffix)
      targets.set(id, heading)
      heading.properties.id = id
    }
    heading.properties.tabIndex = -1
    changed = true
    sections.push({ id, title, level: heading.tagName === 'h2' ? 2 : 3 })
  }
  return { html: changed ? markup.stringify(tree) : html, sections }
}
