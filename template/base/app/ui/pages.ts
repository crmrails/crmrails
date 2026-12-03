// Every page of the app. Entries appear in the navigation in this order.
import type { Page } from './kit'
import { Home } from './pages/Home'
import { Team } from './pages/Team'
// crmrails:page-imports

export const pages: Page[] = [
  { path: '/', title: 'Home', component: Home },
  // crmrails:pages
  { path: '/team', title: 'Team', component: Team, role: 'admin' },
]
