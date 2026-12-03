// The CRM example: companies, contacts, a deals kanban with allowed stage moves, a public contact form.
// Nothing here is hand-written app code; these are the generator commands an agent would run.
export const steps = [
  ['entity', 'companies', 'name:text:required', 'website:text', 'notes:text'],
  ['entity', 'contacts', 'name:text:required', 'email:email', 'phone:text', 'company:ref:companies', 'notes:text'],
  [
    'entity',
    'deals',
    'title:text:required',
    'amount:money',
    'stage:status:lead,qualified,proposal,won,lost',
    'contact:ref:contacts',
    'company:ref:companies',
    '--kanban',
    '--flow',
    'lead:qualified,lost/qualified:proposal,lost/proposal:won,lost/won:lost/lost:lead',
  ],
  ['form', 'contacts', 'name', 'email', 'phone', 'notes', '--path', 'contact-us', '--title', 'Contact us', '--also', 'deals'],
]

/** Russian texts for what the generators leave as // TODO translate in a --lang ru app. */
export const ru = {
  Companies: 'Компании',
  Website: 'Сайт',
  Notes: 'Заметки',
  Deals: 'Сделки',
  Deal: 'Сделка',
  Title: 'Название',
  Amount: 'Сумма',
  Stage: 'Этап',
  lead: 'Лид',
  qualified: 'Квалифицирован',
  proposal: 'Предложение',
  won: 'Выиграна',
  lost: 'Проиграна',
  'Contact us': 'Свяжитесь с нами',
  company: 'компания',
  contact: 'контакт',
  deal: 'сделка',
}
