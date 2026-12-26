import { useLayoutEffect, useRef } from 'react'
import { mathClassName, renderMathInto } from './math.ts'

/** A formula in the Markdown preview, the chat or the LaTeX editor. */
export function MathView({
  latex,
  display = false,
  className,
  srcFrom,
  srcTo,
}: {
  latex: string
  display?: boolean
  className?: string | undefined
  srcFrom?: string | undefined
  srcTo?: string | undefined
}) {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    if (ref.current !== null) renderMathInto(ref.current, latex, display)
  }, [latex, display])
  return (
    <span
      ref={ref}
      className={className ?? mathClassName(display)}
      role="math"
      aria-label={latex}
      title={latex}
      {...(srcFrom === undefined ? {} : { 'data-folio-src-from': srcFrom })}
      {...(srcTo === undefined ? {} : { 'data-folio-src-to': srcTo })}
    />
  )
}
