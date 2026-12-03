// Every page of the app. Entries appear in the navigation in this order.
import type { Page } from './kit'
import { t } from '../i18n'
import { Home } from './pages/Home'
import { Team } from './pages/Team'
// crmrails:page-imports

export const pages: Page[] = [
  { path: '/', title: t('Home'), component: Home },
  // crmrails:pages
  // crmrails:pages-end
  { path: '/team', title: t('Team'), component: Team, role: 'admin' },
]
