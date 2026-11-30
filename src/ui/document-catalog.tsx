import { ArrowRight, FileText, FolderOpen } from '@gravity-ui/icons'
import { Link, getRouteApi } from '@tanstack/react-router'
import { SearchField } from '@zixiao-labs/ui-kits-react'
import { useState, type ReactNode } from 'react'
import { llmsPath } from '../doc-path'
import type { Collection, DocumentEntry } from '../server/store'
import { DocBreadcrumb } from './documents'

const indexRoute = getRouteApi('/docs/')
const collectionRoute = getRouteApi('/docs/$collection/')

function DocumentList({ articles }: { articles: DocumentEntry[] }) {
  return (
    <ul className="doc-list" role="list">
      {articles.map((entry) => (
        <li key={entry.slug}>
          <Link
            to="/docs/$collection/$"
            params={{ collection: entry.collection, _splat: entry.slug }}
          >
            <FileText className="doc-row-icon" aria-hidden />
            <span className="doc-row-copy">
              <strong>{entry.title}</strong>
              {entry.summary && <span className="doc-row-summary">{entry.summary}</span>}
              <span className="doc-row-path">
                {entry.slug}.{entry.format}
              </span>
            </span>
            <ArrowRight className="doc-row-arrow" aria-hidden />
          </Link>
        </li>
      ))}
    </ul>
  )
}

function Catalog({
  collections,
  articles,
  collection,
}: {
  collections: Collection[]
  articles: DocumentEntry[]
  collection?: Collection
}) {
  const [filter, setFilter] = useState('')
  const terms = filter.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const entries = new Map<string, DocumentEntry[]>()
  let count = 0
  for (const article of articles) {
    const text =
      `${article.collection} ${article.title} ${article.summary} ${article.slug}.${article.format}`.toLowerCase()
    if (!terms.every((term) => text.includes(term))) continue
    let group = entries.get(article.collection)
    if (!group) entries.set(article.collection, (group = []))
    group.push(article)
    count++
  }

  let results: ReactNode
  if (!articles.length) {
    results = (
      <section className="doc-empty">
        <FolderOpen aria-hidden />
        <h2>暂无公开文档</h2>
        <p>获得授权的仓库可通过 GitHub Actions 发布文档。</p>
      </section>
    )
  } else if (!count) {
    results = (
      <section className="doc-empty">
        <h2>没有匹配的文档</h2>
        <p>试试更短的关键词，或按文档标题、仓库名、路径搜索。</p>
      </section>
    )
  } else if (collection) {
    results = (
      <section className="doc-group" aria-label="仓库文档">
        <DocumentList articles={entries.get(collection.name)!} />
      </section>
    )
  } else {
    results = collections.map((group) => {
      const matches = entries.get(group.name)
      if (!matches) return null
      return (
        <section className="doc-group" key={group.name}>
          <header className="doc-group-heading">
            <span className="doc-folder-mark">
              <FolderOpen aria-hidden />
            </span>
            <h2>
              <Link to="/docs/$collection" params={{ collection: group.name }}>
                {group.name}
              </Link>
            </h2>
            <span className="doc-group-count">{matches.length} 篇</span>
          </header>
          <DocumentList articles={matches} />
        </section>
      )
    })
  }

  return (
    <main id="main" className="workspace docs-page doc-catalog" tabIndex={-1}>
      {collection && <DocBreadcrumb collection={collection.name} current />}
      <header className="doc-catalog-head">
        <div>
          <p className="doc-eyebrow">{collection ? '仓库文档' : '紫霄实验室 / 技术资料'}</p>
          <h1>{collection?.name ?? '文档库'}</h1>
          <p className="doc-catalog-meta">
            {!collection && <>{collections.length} 个仓库 · </>}
            {articles.length} 篇公开文档
          </p>
        </div>
        {collection && (
          <a className="doc-resource" href={llmsPath(collection.name)}>
            <FileText aria-hidden /> <span>llms.txt</span>
            <ArrowRight className="doc-row-arrow" aria-hidden />
          </a>
        )}
      </header>
      {articles.length > 0 && (
        <div className="doc-toolbar">
          <SearchField
            className="doc-search"
            label={collection ? '搜索仓库文档' : '搜索文档'}
            placeholder={collection ? '标题或路径' : '标题、仓库或路径'}
            value={filter}
            onChange={setFilter}
          />
          <p className="doc-result-count" role="status">
            {terms.length ? `找到 ${count} 篇文档` : collection ? '全部文档' : '按仓库浏览'}
          </p>
        </div>
      )}
      <div className="doc-results">{results}</div>
    </main>
  )
}

export function DocumentIndex() {
  return <Catalog {...indexRoute.useLoaderData()} />
}

export function DocumentCollection() {
  const data = collectionRoute.useLoaderData()
  return <Catalog key={data.collection.name} {...data} collections={[data.collection]} />
}
