import '@fontsource-variable/inter/index.css'
import '@fontsource-variable/newsreader/index.css'
import '@fontsource/jetbrains-mono/400.css'
import '@fontsource/jetbrains-mono/500.css'
import 'misans/lib/Normal/MiSansVF.min.css'
import 'katex/dist/katex.min.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import * as Tooltip from '@radix-ui/react-tooltip'
import { App } from './App.tsx'
import { initAppearance } from './state/appearance.ts'
import { ErrorBoundary } from './ui/ErrorBoundary.tsx'
import './styles/tokens.css'
import './styles/base.css'

initAppearance()

const root = document.getElementById('root')
if (root === null) throw new Error('missing #root')

createRoot(root).render(
  <StrictMode>
    <ErrorBoundary>
      <Tooltip.Provider delayDuration={420} skipDelayDuration={180}>
        <App />
      </Tooltip.Provider>
    </ErrorBoundary>
  </StrictMode>,
)
