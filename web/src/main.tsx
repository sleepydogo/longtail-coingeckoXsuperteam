import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles/app.css'
import './styles/partner.css'
import './styles/stage.css'
import './styles/intro.css'
import './styles/memes.css'
import App from './App.tsx'
import { applyStoredTheme } from './lib/theme.ts'

applyStoredTheme()

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
