import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { SidebarProvider } from '../../web/src/components/ui/sidebar'
import { PelicanPage } from '../../web/src/features/pelican'
import '../../web/src/styles/index.css'

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <SidebarProvider>
      <PelicanPage />
    </SidebarProvider>
  </QueryClientProvider>,
)
