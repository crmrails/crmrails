import { createRoot } from 'react-dom/client'
import { App } from './App'
import { applySavedMode } from './blocks'
import { loadTimeZone } from './kit'

// Light or dark as this person last chose it in the user menu (else the app's mode from crmrails theme).
applySavedMode()
// Times show in the business's time zone (APP_TZ in .env), whatever the viewer's computer is set to.
void loadTimeZone().then(() => createRoot(document.getElementById('root')!).render(<App />))
