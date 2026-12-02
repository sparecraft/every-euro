import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import type { ReactElement } from 'react'
import { DbContext } from '../api/db'
import { NoticeProvider } from '../components/ui'
import type { MockDb } from './mockDb'

export function renderWithDb(ui: ReactElement, mock: MockDb) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } } })
  return render(
    <DbContext.Provider value={mock.db}>
      <QueryClientProvider client={client}>
        <NoticeProvider>{ui}</NoticeProvider>
      </QueryClientProvider>
    </DbContext.Provider>,
  )
}
