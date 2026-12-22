import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { Button, DialogFooter, EmptyState, PanelHeader, SegmentedControl, StatusBadge } from '../src/ui/index.ts'

describe('UI primitives', () => {
  it('renders SegmentedControl with roving tabindex, PanelHeader, StatusBadge, EmptyState, and DialogFooter', () => {
    const segHtml = renderToStaticMarkup(
      createElement(SegmentedControl<'allow' | 'ask' | 'deny'>, {
        ariaLabel: '工具策略',
        value: 'deny',
        onChange: () => undefined,
        options: [
          { value: 'allow', label: '允许', tone: 'success' },
          { value: 'ask', label: '询问', tone: 'warning' },
          { value: 'deny', label: '拒绝', tone: 'danger' },
        ],
      }),
    )
    expect(segHtml).toContain('aria-checked="true"')
    expect(segHtml).toContain('tabindex="0"')
    expect(segHtml).toContain('tabindex="-1"')

    const headerHtml = renderToStaticMarkup(
      createElement(PanelHeader, {
        title: '搜索',
        actions: createElement(StatusBadge, { tone: 'warning', dot: true, children: '待处理' }),
      }),
    )
    expect(headerHtml).toContain('搜索')
    expect(headerHtml).toContain('data-tone="warning"')

    const emptyHtml = renderToStaticMarkup(
      createElement(EmptyState, {
        title: '空',
        description: '说明',
        actions: createElement(Button, { variant: 'primary', busy: true, children: '处理中' }),
      }),
    )
    expect(emptyHtml).toContain('aria-busy="true"')
    expect(emptyHtml).toContain('disabled=""')

    const footerHtml = renderToStaticMarkup(
      createElement(DialogFooter, {
        summary: '共 3 项',
        children: [
          createElement(Button, { key: 'c', variant: 'secondary', children: '取消' }),
          createElement(Button, { key: 'd', variant: 'danger', children: '删除' }),
        ],
      }),
    )
    expect(footerHtml).toContain('共 3 项')
    expect(footerHtml).toContain('data-variant="danger"')
  })
})
