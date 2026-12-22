import { EditorView } from '@codemirror/view'

/**
 * CodeMirror theme built from the design tokens in `styles/tokens.css`: every colour and
 * size is a `var(--...)`, so the editor follows the tokens and there is one source of truth.
 */
export const workbenchTheme = EditorView.theme(
  {
    '&': {
      height: '100%',
      color: 'var(--text-reading)',
      backgroundColor: 'var(--bg-app)',
      fontSize: 'var(--fs-editor)',
    },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: 'var(--font-ui)',
      lineHeight: 'var(--lh-editor)',
      overflow: 'auto',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--bg-app)',
      color: 'var(--text-muted)',
      borderRight: 'none',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'transparent',
    },
    '.cm-content': {
      padding: '38px 36px 96px',
      maxWidth: '720px',
      margin: '0 auto',
      caretColor: 'var(--accent-default)',
    },
    '[data-width="wide"] & .cm-content': {
      maxWidth: 'none',
      padding: '38px 44px 96px',
    },
    '@container editor (max-width: 560px)': {
      '.cm-content': { padding: '24px 20px 80px', maxWidth: 'none' },
      '[data-width="wide"] & .cm-content': { padding: '24px 20px 80px' },
    },
    '@container editor (max-width: 359px)': {
      '.cm-content': { padding: '20px 12px 72px' },
    },
    '.cm-line': { padding: '0' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--accent-default)', borderLeftWidth: '2px' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection': {
      backgroundColor: 'var(--selection-bg)',
      color: 'var(--text-primary)',
    },
    '.cm-activeLine': { backgroundColor: 'transparent' },
    '&.cm-focused .cm-activeLine': {
      backgroundColor: 'transparent',
    },
    '&.cm-focused .cm-activeLine.cm-lp-h': {
      backgroundColor: 'transparent',
    },

    // ── live preview ──
    '.cm-lp-h': { fontWeight: 'var(--fw-semibold)' },
    '.cm-lp-h1': { fontSize: 'var(--fs-h1)', lineHeight: 'var(--lh-h1)', letterSpacing: '-0.025em', paddingBottom: '6px' },
    '.cm-lp-h2': { fontSize: 'var(--fs-h2)', lineHeight: 'var(--lh-h2)', letterSpacing: '-0.015em', paddingTop: '10px', paddingBottom: '2px' },
    '.cm-lp-h3': { fontSize: '15.5px', lineHeight: '26px', paddingTop: '6px' },
    '.cm-lp-h4, .cm-lp-h5, .cm-lp-h6': { fontSize: 'var(--fs-editor)' },
    '.cm-lp-strong': { fontWeight: 'var(--fw-bold)' },
    '.cm-lp-em': { fontStyle: 'italic' },
    '.cm-lp-strike': { textDecoration: 'line-through', color: 'var(--text-secondary)' },
    '.cm-lp-code': {
      fontFamily: 'var(--font-mono)',
      fontSize: '0.9em',
      backgroundColor: 'var(--bg-elevated)',
      borderRadius: 'var(--radius-sm)',
      padding: '1px 4px',
    },
    '.cm-lp-link': { color: 'var(--accent-link)', textDecoration: 'underline', textUnderlineOffset: '3px', cursor: 'pointer' },
    '.cm-lp-marker': { color: 'var(--text-muted)' },
    '.cm-lp-bullet': { display: 'inline-block', width: '1.6em', textAlign: 'center', color: 'var(--text-secondary)' },
    // Blank separator lines: short, so blocks sit 12-14px apart as in the design.
    '.cm-lp-blank': { lineHeight: '14px' },
    '.cm-lp-mathblock': {
      backgroundColor: 'var(--bg-elevated)',
      borderRadius: '0',
      padding: '4px 16px',
      textAlign: 'center',
      cursor: 'pointer',
    },
    '.cm-lp-mathblock-open': {
      borderRadius: 'var(--radius-md) var(--radius-md) 0 0',
      padding: '8px 16px 0',
      lineHeight: '0',
      fontSize: '0',
    },
    '.cm-lp-mathblock-close': {
      borderRadius: '0 0 var(--radius-md) var(--radius-md)',
      padding: '0 16px 8px',
      lineHeight: '0',
      fontSize: '0',
    },
    '.cm-lp-mathblock-open-active': {
      borderRadius: 'var(--radius-md) var(--radius-md) 0 0',
      padding: '6px 16px 0',
    },
    '.cm-lp-mathblock-close-active': {
      borderRadius: '0 0 var(--radius-md) var(--radius-md)',
      padding: '0 16px 6px',
    },
    '.cm-lp-mathfence-hidden': {
      display: 'none',
    },
    '.cm-math': {
      color: 'var(--text-primary)',
      cursor: 'pointer',
      borderRadius: 'var(--radius-xs)',
      transition: 'background var(--dur-fast) var(--ease-out)',
    },
    '.cm-math:hover': {
      backgroundColor: 'var(--bg-hover-soft)',
    },
    '.cm-math-inline': { padding: '0 2px' },
    '.cm-math-display': {
      display: 'block',
      padding: '4px 8px',
      maxWidth: '100%',
      overflowX: 'auto',
      textAlign: 'center',
    },
    '.cm-math-display .katex-display': {
      margin: '0',
    },
    '.cm-math-fallback': {
      fontFamily: 'var(--font-mono)',
      fontSize: '0.9em',
      color: 'var(--status-danger)',
    },
    '.cm-lp-widget-card': {
      display: 'flex',
      flexDirection: 'column',
      margin: 'var(--space-2-5) 0',
      borderRadius: 'var(--radius-card)',
      border: '1px solid var(--border-default)',
      backgroundColor: 'var(--bg-elevated)',
      overflow: 'hidden',
      boxShadow: 'var(--shadow-xs)',
    },
    '.cm-lp-widget-head': {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'space-between',
      height: 'var(--control-height)',
      padding: '0 var(--space-2-5)',
      borderBottom: '1px solid var(--border-subtle)',
      backgroundColor: 'var(--bg-surface-sunken)',
    },
    '.cm-lp-widget-title': {
      fontSize: 'var(--fs-small)',
      fontWeight: 'var(--fw-medium)',
      color: 'var(--text-primary)',
    },
    '.cm-lp-widget-btn': {
      height: 'var(--control-height-xs)',
      padding: '0 var(--space-2)',
      borderRadius: 'var(--radius-xs)',
      fontSize: 'var(--fs-label)',
      color: 'var(--text-secondary)',
      cursor: 'pointer',
    },
    '.cm-lp-widget-btn:hover': {
      backgroundColor: 'var(--bg-hover)',
      color: 'var(--text-primary)',
    },
    '.cm-lp-widget-frame': {
      width: '100%',
      border: '0',
      display: 'block',
      backgroundColor: 'var(--bg-app)',
    },
    '.cm-line.cm-lp-quote': {
      backgroundColor: 'var(--quote-bg)',
      padding: '2px 14px',
      color: 'var(--text-secondary)',
    },
    '.cm-line.cm-lp-quote-first': {
      borderRadius: '10px 10px 0 0',
      paddingTop: '8px',
    },
    '.cm-line.cm-lp-quote-last': {
      borderRadius: '0 0 10px 10px',
      paddingBottom: '8px',
    },
    '.cm-line.cm-lp-quote-first.cm-lp-quote-last': {
      borderRadius: '10px',
    },
    '.cm-line.cm-lp-callout-note': { backgroundColor: 'var(--accent-soft)', color: 'var(--text-reading)' },
    '.cm-line.cm-lp-callout-tip': { backgroundColor: 'var(--surface-success-soft)', color: 'var(--text-reading)' },
    '.cm-line.cm-lp-callout-warn': { backgroundColor: 'var(--surface-attention)', color: 'var(--text-reading)' },
    '.cm-line.cm-lp-callout-help': { backgroundColor: 'rgba(103, 65, 184, 0.09)', color: 'var(--text-reading)' },
    '.cm-line.cm-lp-codeblock': {
      backgroundColor: 'var(--bg-input)',
      fontFamily: 'var(--font-mono)',
      fontSize: 'var(--fs-mono-small)',
      lineHeight: '1.65',
      padding: '0 14px',
    },
    '.cm-line.cm-lp-codeblock-open': {
      borderRadius: '10px 10px 0 0',
      paddingTop: '6px',
      backgroundColor: 'var(--bg-elevated)',
    },
    '.cm-line.cm-lp-codeblock-close': {
      borderRadius: '0 0 10px 10px',
      paddingBottom: '6px',
    },
    '.cm-line.cm-lp-codefence': { color: 'var(--text-muted)', fontSize: '11px' },
    '.cm-line.cm-lp-hr': {
      color: 'var(--text-muted)',
    },
    '.cm-line.cm-lp-frontmatter': {
      fontFamily: 'var(--font-mono)',
      fontSize: '12px',
      lineHeight: '1.6',
      fontWeight: 'var(--fw-normal)',
      color: 'var(--text-meta)',
      backgroundColor: 'var(--bg-sidebar)',
      padding: '0 12px',
    },
    '.cm-line.cm-lp-hr-rendered': {
      color: 'transparent',
      backgroundImage: 'linear-gradient(var(--border-subtle), var(--border-subtle))',
      backgroundRepeat: 'no-repeat',
      backgroundSize: '100% 1px',
      backgroundPosition: 'center',
      lineHeight: '20px',
      userSelect: 'none',
    },

    // Citation chip (NotebookLM-style pill: calm cobalt ink, tabular numerals)
    '.cm-anchor-chip': {
      display: 'inline-flex',
      alignItems: 'center',
      gap: '4px',
      height: '20px',
      padding: '1px 8px',
      boxSizing: 'content-box',
      verticalAlign: 'middle',
      border: '1px solid transparent',
      borderRadius: 'var(--radius-pill)',
      backgroundColor: 'var(--chip-bg)',
      backgroundClip: 'padding-box',
      color: 'var(--chip-fg)',
      fontFamily: 'var(--font-mono)',
      fontSize: 'var(--fs-label)',
      fontWeight: 'var(--fw-medium)',
      lineHeight: 'var(--lh-label)',
      fontVariantNumeric: 'tabular-nums',
      cursor: 'pointer',
      userSelect: 'text',
    },
    '.cm-anchor-chip:hover': { borderColor: 'var(--accent-default)' },
    '.cm-anchor-chip[data-jumpable="false"]': {
      backgroundColor: 'var(--bg-elevated)',
      borderColor: 'var(--border-default)',
      color: 'var(--text-secondary)',
      cursor: 'default',
    },
    '.cm-anchor-chip[data-jumpable="false"]:hover': {
      borderColor: 'var(--text-muted)',
    },

    // Slot for the ghost-text completion of a later milestone (text/ghost)
    '.cm-ghost-text': { color: 'var(--text-ghost)' },

    // ── search panel ──
    '.cm-panels': { backgroundColor: 'var(--bg-chrome)', color: 'var(--text-secondary)' },
    '.cm-panels.cm-panels-top': { borderBottom: '1px solid var(--border-subtle)' },
    '.cm-panel.cm-search': { padding: '6px 12px', fontSize: 'var(--fs-small)' },
    '.cm-panel.cm-search input, .cm-panel.cm-search button': {
      fontSize: 'var(--fs-small)',
      backgroundColor: 'var(--bg-input)',
      color: 'var(--text-primary)',
      border: '1px solid var(--border-default)',
      borderRadius: 'var(--radius)',
      margin: '2px',
    },
    '.cm-panel.cm-search button:hover': { backgroundColor: 'var(--bg-hover)' },
    '.cm-panel.cm-search label': { fontSize: 'var(--fs-small)', color: 'var(--text-secondary)' },
    '.cm-searchMatch': { backgroundColor: 'var(--search-match-bg)' },
    '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'var(--search-match-active)' },
  },
  { dark: false },
)
