import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { Logo } from './Logo'

describe('Logo', () => {
  it('renders accessible Little A Stock SVG mark', () => {
    const html = renderToStaticMarkup(<Logo size={26} />)
    expect(html).toContain('role="img"')
    expect(html).toContain('aria-label="Little A Stock（小A看盘）"')
    expect(html).toContain('width="26"')
    expect(html).toContain('height="26"')
  })

  it('supports custom accessible label override', () => {
    const html = renderToStaticMarkup(<Logo label="Custom Desk" />)
    expect(html).toContain('aria-label="Custom Desk"')
  })
})
