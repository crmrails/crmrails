// Every page of the app. Entries appear in the navigation in this order.
import type { Page } from './kit'
import { t } from '../i18n'
import { Home } from './pages/Home'
import { Team } from './pages/Team'
import { Account } from './pages/Account'
import { Changes } from './pages/Changes'
import { Problems } from './pages/Problems'
import { AcceptInvite, ForgotPassword, ResetPassword } from './pages/Password'
import { VerifyEmail } from './pages/VerifyEmail'
// crmrails:page-imports

export const pages: Page[] = [
  { path: '/', title: t('Home'), component: Home },
  // crmrails:pages
  // crmrails:pages-end
  { path: '/team', title: t('Team'), component: Team, role: 'admin' },
  // Not in the menu: organization admins never open it; the app's first admin, on this computer, opens /#/changes.
  { path: '/changes', title: t('Changes'), component: Changes, role: 'admin', icon: 'history', hidden: true },
  { path: '/problems', title: t('Problems'), component: Problems, role: 'admin', icon: 'triangle-alert' },
  { path: '/account', title: t('My account'), component: Account, hidden: true },
  // Sign-in pages for people who are not signed in: links from e-mails land here.
  { path: '/forgot', title: t('Forgot password'), component: ForgotPassword, public: true },
  { path: '/reset/:token', title: t('New password'), component: ResetPassword, public: true },
  { path: '/invite/:token', title: t('Welcome to the team'), component: AcceptInvite, public: true },
  { path: '/verify/:token', title: t('Confirm your e-mail'), component: VerifyEmail, public: true },
]
