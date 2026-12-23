import { create } from 'zustand'
import type { StreamFilters } from './model'

interface ListState {
  query: string
  page: number
  pageSize: number
  filters: StreamFilters
  setQuery: (query: string) => void
  setPage: (page: number) => void
  setPageSize: (pageSize: number) => void
  setFilters: (filters: StreamFilters) => void
}

export const useListStore = create<ListState>(/** 初始化视频源查询和分页状态。 */ set => ({
  query: '',
  page: 1,
  pageSize: 20,
  filters: {},
  /** 更新检索关键词并重置分页。 */
  setQuery: query => set({ query, page: 1 }),
  /** 切换视频源列表页码。 */
  setPage: page => set({ page }),
  /** 更新每页显示数量。 */
  setPageSize: pageSize => set({ pageSize, page: 1 }),
  /** 应用筛选条件并重置分页。 */
  setFilters: filters => set({ filters, page: 1 }),
}))
