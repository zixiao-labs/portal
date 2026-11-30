import { createFileRoute, lazyRouteComponent } from '@tanstack/react-router'
import { canonicalOrigin } from '../deployment.mjs'
import { documentCollection } from '../doc-data'
import { collectionPath, llmsPath } from '../doc-path'

export const Route = createFileRoute('/docs/$collection/')({
  loader: ({ params }) => documentCollection({ data: params.collection }),
  head: ({ loaderData }) => {
    if (!loaderData) return {}
    const { name, repository } = loaderData.collection
    return {
      meta: [
        { title: `${name}｜紫霄实验室文档库` },
        { name: 'description', content: `浏览 ${repository} 发布的公开文档。` },
      ],
      links: [
        { rel: 'canonical', href: canonicalOrigin + collectionPath(name) },
        { rel: 'alternate', type: 'text/plain', href: canonicalOrigin + llmsPath(name) },
      ],
    }
  },
  component: lazyRouteComponent(() => import('../ui/document-catalog'), 'DocumentCollection'),
})
