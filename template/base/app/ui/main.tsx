import { createRoot } from 'react-dom/client'
import { App } from './App'
import { applySavedMode } from './blocks'

// Light or dark as this person last chose it in the user menu (else the app's mode from crmrails theme).
applySavedMode()
createRoot(document.getElementById('root')!).render(<App />)
