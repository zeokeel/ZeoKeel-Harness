import { beforeEach, describe, expect, it, vi } from 'vitest'
import { render, screen, waitFor } from '@testing-library/react'
import { request } from '../api'
import { UserSearchSelect } from './user-search-select'

const mockRequest = vi.mocked(request)

// 候选列表只取前 200 人（服务端 size 上限）；已设主管恰好不在这一页里。
const FIRST_PAGE = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, username: `u${i + 1}` }))

beforeEach(() => {
  mockRequest.mockReset()
  mockRequest.mockImplementation(async (path: string) => {
    if (String(path).startsWith('/api/server/admin/users?')) return { users: FIRST_PAGE, total: 500 }
    return {}
  })
})

// AUDIT-2026-12-08 F-9：用户超过 200 人时，已设主管不在候选页里，按钮显示成
// 「未选择」占位 —— 管理员会以为部门没有主管，保存时还可能误改。
describe('UserSearchSelect 已选值不在候选页（F-9）', () => {
  it('父组件给出已知用户名时显示该用户名，而不是占位文案', async () => {
    render(<UserSearchSelect value="321" valueLabel="zed" onValueChange={() => {}} ariaLabel="部门主管" placeholder="搜索并选择主管" allowEmpty />)
    await waitFor(() => expect(mockRequest).toHaveBeenCalled())
    const btn = screen.getByRole('combobox', { name: '部门主管' })
    await waitFor(() => expect(btn).toHaveTextContent('zed'))
    expect(btn).not.toHaveTextContent('搜索并选择主管')
  })

  it('不知道用户名时至少显示用户 ID（不说成「未选择」）', async () => {
    render(<UserSearchSelect value="321" onValueChange={() => {}} ariaLabel="部门主管" placeholder="搜索并选择主管" allowEmpty />)
    await waitFor(() => expect(mockRequest).toHaveBeenCalled())
    const btn = screen.getByRole('combobox', { name: '部门主管' })
    await waitFor(() => expect(btn).toHaveTextContent('#321'))
    expect(btn).not.toHaveTextContent('搜索并选择主管')
  })

  it('值在候选页里时照常显示用户名；value=0 + allowEmpty 显示「未设置」', async () => {
    const { rerender } = render(<UserSearchSelect value="7" onValueChange={() => {}} ariaLabel="部门主管" allowEmpty />)
    await waitFor(() => expect(screen.getByRole('combobox', { name: '部门主管' })).toHaveTextContent('u7'))
    rerender(<UserSearchSelect value="0" onValueChange={() => {}} ariaLabel="部门主管" allowEmpty />)
    expect(screen.getByRole('combobox', { name: '部门主管' })).toHaveTextContent('未设置')
  })
})
