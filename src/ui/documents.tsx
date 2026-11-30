import { ArrowLeft, ChevronDown, ChevronRight, ListUl } from '@gravity-ui/icons'
import { Link } from '@tanstack/react-router'
import type { ArticleSection } from '../server/article-outline'
import type { DocumentPage } from '../server/store'

export function DocBreadcrumb({ collection, current }: { collection: string; current?: boolean }) {
  return (
    <nav className="doc-breadcrumb" aria-label="面包屑">
      <Link to="/docs">文档库</Link>
      <ChevronRight aria-hidden />
      {current ? (
        <span aria-current="page">{collection}</span>
      ) : (
        <Link to="/docs/$collection" params={{ collection }}>
          {collection}
        </Link>
      )}
    </nav>
  )
}

function DocFormat({ format }: { format: string }) {
  return <span className="doc-format">{format.toUpperCase()}</span>
}

function SectionLinks({ sections }: { sections: ArticleSection[] }) {
  let hasChapter = false
  return (
    <ul className="doc-section-links" role="list">
      {sections.map(({ id, title, level }) => {
        if (level === 2) hasChapter = true
        return (
          <li key={id} className={level === 3 && hasChapter ? 'doc-section-sub' : undefined}>
            <a href={`#${encodeURIComponent(id)}`}>{title}</a>
          </li>
        )
      })}
    </ul>
  )
}

export function DocumentArticle({ page }: { page: DocumentPage & { sections: ArticleSection[] } }) {
  const date = new Date(page.published * 1000).toISOString().slice(0, 10)
  const hasSections = page.sections.length > 0
  return (
    <main className="workspace docs-page doc-reader" id="main" tabIndex={-1}>
      <DocBreadcrumb collection={page.collection} />
      <div className="doc-reading-layout" data-outline={hasSections ? '' : undefined}>
        <article>
          <header className="doc-article-head">
            <h1>{page.title}</h1>
            <p className="doc-article-meta">
              <DocFormat format={page.format} />
              <span>
                更新于 <time dateTime={date}>{date}</time>（UTC）
              </span>
            </p>
          </header>
          {hasSections && (
            <details className="doc-toc-mobile">
              <summary>
                <ListUl aria-hidden />
                <span>本页目录</span>
                <ChevronDown className="doc-toc-chevron" aria-hidden />
              </summary>
              <nav aria-label="本页目录">
                <SectionLinks sections={page.sections} />
              </nav>
            </details>
          )}
          <div className="doc-prose" dangerouslySetInnerHTML={{ __html: page.html }} />
          <footer className="doc-article-foot">
            <Link
              className="doc-resource"
              to="/docs/$collection"
              params={{ collection: page.collection }}
            >
              <ArrowLeft aria-hidden /> 返回仓库文档
            </Link>
          </footer>
        </article>
        {hasSections && (
          <nav className="doc-toc-rail" aria-label="本页目录">
            <p>
              <ListUl aria-hidden /> 本页目录
            </p>
            <SectionLinks sections={page.sections} />
          </nav>
        )}
      </div>
    </main>
  )
}
