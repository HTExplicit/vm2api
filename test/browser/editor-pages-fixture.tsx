import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router'
import { createRoot } from 'react-dom/client'
import { OnboardFlow } from '../../web/src/features/import/onboard-flow'
import { VmSchedulingEditor } from '../../web/src/features/vm/vm-scheduling'
import { KeysPage } from '../../web/src/features/keys'
import { PoolsListPage } from '../../web/src/features/pools/list-page'
import { PoolDetailPage } from '../../web/src/features/pools/detail-page'
import '../../web/src/styles/index.css'

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
const root = createRootRoute({ component: Outlet })
const layout = createRoute({ getParentRoute: () => root, id: '_authenticated', component: Outlet })
const routes = layout.addChildren([
  createRoute({ getParentRoute: () => layout, path: '/onboard', component: OnboardFlow }),
  createRoute({
    getParentRoute: () => layout,
    path: '/priority',
    component: () => <VmSchedulingEditor vm={{ id: 'fixture', schedule_level_mode: 'auto', schedule_level: 6 }} />,
  }),
  createRoute({ getParentRoute: () => layout, path: '/keys', component: KeysPage }),
  createRoute({ getParentRoute: () => layout, path: '/pools', component: PoolsListPage }),
  createRoute({ getParentRoute: () => layout, path: '/pools/$poolId', component: PoolDetailPage }),
])
const router = createRouter({
  routeTree: root.addChildren([routes]),
  history: createMemoryHistory({ initialEntries: [location.pathname] }),
})
Object.assign(window, { refetchPanel: () => client.refetchQueries({ type: 'active' }) })
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}>
    <RouterProvider router={router} />
  </QueryClientProvider>,
)
