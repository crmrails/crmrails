// What changed between two models of an app (src/lib/model.mjs), in plain words for the owner, in the app's language:
// who may now see or change what first, then money, messages, public pages and forms, what was deleted, new tables and
// fields. Each item: { group, risk, code, text }; risk 'risky' (new access to existing data, deleted data), 'attention'
// (money, messages, things open to anyone) or 'info'. Names come from the models (labels, the app's dictionary), never
// data: no rows, no values of .env.
import { dictionary, modelsOf } from './model.mjs'
import { loadConfig } from './project.mjs'

export const GROUPS = ['access', 'money', 'messages', 'public', 'deleted', 'new', 'other']
const RISKS = ['risky', 'attention', 'info']
export const MARK = { risky: '!', attention: '*', info: '-' }

/** Each language: headings, the words of each item, and the small words they are built from. */
export const WORDS = {
  en: {
    head: { access: 'Who can see or change what', money: 'Money', messages: 'Messages and scheduled work', public: 'Public pages and forms', deleted: 'Deleted', new: 'New tables and fields', other: 'Other' },
    since: 'Changes since {when}',
    lost: { text: 'Undo would lose what was entered after this change: {list}. Nothing was changed.', added: '{n} added', changed: '{n} changed' },
    nothing: 'Nothing that matters to people changed.',
    history: 'Every change since the app was created ({when}), newest first',
    step: {
      created: 'The app was created.',
      view: 'New saved list in {table}: {name}.',
      total: 'New total in {table}: {name}.',
      report: 'New report: {name}.',
      calendar: 'New calendar of {table}.',
      print: 'New printable document for {table}.',
      views: 'People can now save their own filters in {table}.',
      bulk: 'Many {table} can now be changed at once.',
      comments: 'People can now leave comments in {table}.',
      tasks: 'Tasks can now be set in {table}.',
      import: 'Records were brought into {table} from another service.',
      ship: 'The app was put online.',
      other: 'Screens or totals changed; nobody gained access to anything.',
    },
    legend: '! check with the person (new access, deleted data) · * money, messages, open to anyone · - for information',
    role: (r) => plural(cap(r)),
    account: (k) => `${cap(k)} accounts`,
    visitors: 'Visitors',
    q: (s) => s,
    scope: { all: 'all of them', own: 'only their own', id: 'only their own record', col: 'those linked to them by {field}', rule: 'by the rule {name}' },
    act: { create: 'add', update: 'change', delete: 'delete', export: 'download', reassign: 'hand to another person' },
    pay: { 'one-time': 'one payment each', package: 'packages of credits', subscription: 'a monthly charge', balance: 'paid in parts' },
    type: { text: 'text', email: 'an e-mail', number: 'a number', money: 'an amount of money', date: 'a date', datetime: 'a date and time', bool: 'yes or no', choice: 'a choice from a list', link: 'a link to another record', file: 'a file', data: 'data' },
    to: { owner: 'the person in charge' },
    unit: { m: ['minute', 'minutes'], h: ['hour', 'hours'], d: ['day', 'days'], w: ['week', 'weeks'], mo: ['month', 'months'] },
    before: '{n} before', after: '{n} after', every: 'every {n}', every1: { m: 'every minute', h: 'every hour', d: 'every day', w: 'every week', mo: 'every month' },
    where: { fly: 'Fly.io', server: 'a server', folder: 'a folder' },
    service: { payments: 'Online payments', email: 'Sending e-mail', telegram: 'Telegram', sms: 'SMS', backups: 'Backups to cloud storage', servers: 'A server provider', webhooks: 'Webhook secrets' },
    adminsOnly: 'only admins',
    everything: 'every field',
    items: {
      see: '{who} can now see {table} ({scope}).',
      'see-export': '{who} can now see {table} ({scope}) and download them as a file.',
      'see-field': '{who} can now see the {field} field of {table}.',
      scope: '{who} can now see more of {table}: {scope} (before: {was}).',
      do: '{who} can now {actions} {table}.',
      export: '{who} can now download {table} as a file.',
      reassign: '{who} can now hand {table} to another person.',
      'lose-see': '{who} can no longer see {table}.',
      'lose-do': '{who} can no longer {actions} {table}.',
      hide: '{who} no longer see the {field} field of {table}.',
      narrower: '{who} now see less of {table}: {scope} (before: {was}).',
      'role-new': 'New role: {name}.',
      'role-gone': 'Role removed: {name}.',
      'account-new': 'People outside the company can now sign in: {who}, each tied to one record of {table}.',
      'account-gone': '{who} can no longer sign in.',
      signup: 'Anyone can now create an account by themselves: {who}.',
      'admin-only-gone': '{name} is no longer for admins only.',
      'public-read': 'Visitors can now see {table}: {fields}.',
      'public-read-gone': 'Visitors can no longer see {table}.',
      'pay-new': '{table} can now be paid online ({kind}).',
      'pay-new-by': '{table} can now be paid online by {who} ({kind}).',
      'pay-changed': 'How {table} are paid changed: {kind}.',
      'pay-gone': '{table} can no longer be paid online.',
      'invoices-new': 'New: invoices for {table}, with a PDF and a pay link.',
      'invoices-gone': 'Invoices were removed.',
      'money-field-new': 'New amount of money: {field} in {table}; seen by {seen}.',
      'money-field-type': '{field} in {table} is now an amount of money.',
      'reminder-new': 'New reminder about {table}: to {to}, {when} {field}.',
      'reminder-gone': 'Reminder removed: {table}, {field}.',
      'job-new': 'New scheduled job: {name}, {every}.',
      'job-gone': 'Scheduled job removed: {name}.',
      'channel-new': 'Messages can now go by {channel}.',
      'channel-gone': 'Messages no longer go by {channel}.',
      'integration-new': '{service}: keys were added to the settings.',
      'integration-gone': '{service}: keys were removed from the settings.',
      'page-new': 'New public page anyone can open: {title} ({path}).',
      'page-gone': 'Public page removed: {title} ({path}).',
      'form-new': 'Anyone can now send the form {title}; it adds {table}.',
      'hook-new': 'Another service ({name}) can now add {table} through a secret address.',
      'signin-new': 'A sign-in page for {who} is now open on the internet.',
      'pay-links-new': 'Pay links are open: anyone with a link can pay it.',
      'inbound-new': 'Telegram or SMS can now send messages into the app.',
      'write-new': 'New public address that accepts data from anyone: {path}.',
      'write-gone': 'Public address removed: {path}.',
      'table-gone': 'The table {table} was deleted, with everything stored in it.',
      'field-gone': 'The field {field} of {table} was deleted, with what was stored in it.',
      'table-new': 'New table: {table}; seen by {seen}.',
      'field-new': 'New field {field} in {table}; seen by {seen}.',
      'field-required': '{field} in {table} is now required.',
      'field-type': '{field} in {table} is now {type}.',
      'deploy-new': 'The app now goes online to {where}{domain}.',
      'deploy-gone': 'Deploy target removed: {name}.',
    },
  },
  ru: {
    head: { access: 'Кто что видит и меняет', money: 'Деньги', messages: 'Сообщения и задания по расписанию', public: 'Публичные страницы и формы', deleted: 'Удалено', new: 'Новые таблицы и поля', other: 'Прочее' },
    since: 'Изменения с {when}',
    lost: { text: 'Отмена потеряет то, что внесли после этого изменения: {list}. Ничего не изменено.', added: 'добавлено: {n}', changed: 'изменено: {n}' },
    nothing: 'Ничего важного для людей не изменилось.',
    history: 'Все изменения с создания приложения ({when}), новые сверху',
    step: {
      created: 'Приложение создано.',
      view: 'Новый сохранённый список в {table}: {name}.',
      total: 'Новый итог в {table}: {name}.',
      report: 'Новый отчёт: {name}.',
      calendar: 'Новый календарь {table}.',
      print: 'Новый документ для печати из {table}.',
      views: 'Теперь в {table} можно сохранять свои фильтры.',
      bulk: 'Теперь можно менять сразу много записей {table}.',
      comments: 'Теперь в {table} можно оставлять комментарии.',
      tasks: 'Теперь в {table} можно ставить задачи.',
      import: 'В {table} перенесены записи из другого сервиса.',
      ship: 'Приложение выложено в интернет.',
      other: 'Изменились экраны или итоги; доступа ни у кого не прибавилось.',
    },
    legend: '! обсудите с человеком (новый доступ, удалённые данные) · * деньги, сообщения, открыто всем · - для сведения',
    role: (r) => `Роль «${r}»`,
    account: (k) => `Учётная запись «${k}»`,
    visitors: 'Любой посетитель',
    q: (s) => `«${s}»`,
    scope: { all: 'все записи', own: 'только свои', id: 'только свою запись', col: 'те, что связаны с ним через {field}', rule: 'по правилу {name}' },
    act: { create: 'добавлять', update: 'изменять', delete: 'удалять', export: 'выгружать', reassign: 'передавать другому сотруднику' },
    pay: { 'one-time': 'разовая оплата', package: 'пакеты занятий', subscription: 'ежемесячное списание', balance: 'оплата частями' },
    type: { text: 'текстом', email: 'адресом эл. почты', number: 'числом', money: 'суммой денег', date: 'датой', datetime: 'датой и временем', bool: 'да/нет', choice: 'выбором из списка', link: 'ссылкой на другую запись', file: 'файлом', data: 'данными' },
    to: { owner: 'ответственный' },
    unit: { m: ['минуту', 'минуты', 'минут'], h: ['час', 'часа', 'часов'], d: ['день', 'дня', 'дней'], w: ['неделю', 'недели', 'недель'], mo: ['месяц', 'месяца', 'месяцев'] },
    before: 'за {n} до', after: 'через {n} после', every: 'раз в {n}', every1: { m: 'каждую минуту', h: 'каждый час', d: 'каждый день', w: 'каждую неделю', mo: 'каждый месяц' },
    where: { fly: 'Fly.io', server: 'сервер', folder: 'папку' },
    service: { payments: 'Онлайн-оплата', email: 'Отправка эл. почты', telegram: 'Telegram', sms: 'SMS', backups: 'Резервные копии в облаке', servers: 'Провайдер серверов', webhooks: 'Секреты вебхуков' },
    adminsOnly: 'только администраторы',
    everything: 'все поля',
    items: {
      see: '{who} теперь может видеть {table} ({scope}).',
      'see-export': '{who} теперь может видеть {table} ({scope}) и выгружать в файл.',
      'see-field': '{who} теперь может видеть поле {field} в {table}.',
      scope: '{who} теперь видит больше в {table}: {scope} (раньше: {was}).',
      do: '{who} теперь может {actions} записи в {table}.',
      export: '{who} теперь может выгружать {table} в файл.',
      reassign: '{who} теперь может передавать записи {table} другому сотруднику.',
      'lose-see': '{who} больше не видит {table}.',
      'lose-do': '{who} больше не может {actions} записи в {table}.',
      hide: '{who} больше не видит поле {field} в {table}.',
      narrower: '{who} теперь видит меньше в {table}: {scope} (раньше: {was}).',
      'role-new': 'Новая роль: {name}.',
      'role-gone': 'Роль удалена: {name}.',
      'account-new': 'Теперь могут входить люди не из компании: учётные записи {name}, каждая привязана к одной записи {table}.',
      'account-gone': 'Учётные записи {name} больше не могут входить.',
      signup: 'Теперь любой может сам создать учётную запись {name}.',
      'admin-only-gone': '{name} теперь доступно не только администраторам.',
      'public-read': 'Любой посетитель теперь видит {table}: {fields}.',
      'public-read-gone': 'Посетители больше не видят {table}.',
      'pay-new': '{table} теперь можно оплатить онлайн ({kind}).',
      'pay-new-by': 'Учётные записи {name} теперь могут оплачивать {table} онлайн ({kind}).',
      'pay-changed': 'Оплата {table} изменилась: {kind}.',
      'pay-gone': '{table} больше нельзя оплатить онлайн.',
      'invoices-new': 'Новое: счета для {table}, с PDF и ссылкой на оплату.',
      'invoices-gone': 'Счета удалены.',
      'money-field-new': 'Новая сумма денег: {field} в {table}; видят: {seen}.',
      'money-field-type': '{field} в {table} теперь сумма денег.',
      'reminder-new': 'Новое напоминание о {table}: получатель — {to}, {when} {field}.',
      'reminder-gone': 'Напоминание удалено: {table}, {field}.',
      'job-new': 'Новое задание по расписанию: {name}, {every}.',
      'job-gone': 'Задание по расписанию удалено: {name}.',
      'channel-new': 'Сообщения теперь могут уходить через {channel}.',
      'channel-gone': 'Сообщения больше не уходят через {channel}.',
      'integration-new': '{service}: в настройки добавлены ключи.',
      'integration-gone': '{service}: ключи убраны из настроек.',
      'page-new': 'Новая публичная страница, её может открыть любой: {title} ({path}).',
      'page-gone': 'Публичная страница удалена: {title} ({path}).',
      'form-new': 'Любой теперь может отправить форму {title}; она добавляет {table}.',
      'hook-new': 'Другой сервис ({name}) теперь может добавлять {table} через секретный адрес.',
      'signin-new': 'Страница входа для учётных записей {name} теперь открыта в интернете.',
      'pay-links-new': 'Ссылки на оплату открыты: любой, у кого есть ссылка, может оплатить.',
      'inbound-new': 'Telegram или SMS теперь могут присылать сообщения в приложение.',
      'write-new': 'Новый публичный адрес, принимающий данные от любого: {path}.',
      'write-gone': 'Публичный адрес удалён: {path}.',
      'table-gone': 'Таблица {table} удалена вместе со всем, что в ней было.',
      'field-gone': 'Поле {field} в {table} удалено вместе с тем, что в нём было.',
      'table-new': 'Новая таблица: {table}; видят: {seen}.',
      'field-new': 'Новое поле {field} в {table}; видят: {seen}.',
      'field-required': '{field} в {table} теперь обязательно.',
      'field-type': '{field} в {table} теперь является {type}.',
      'deploy-new': 'Приложение теперь выкладывается на {where}{domain}.',
      'deploy-gone': 'Цель выкладки удалена: {name}.',
    },
  },
  es: {
    head: { access: 'Quién puede ver o cambiar qué', money: 'Dinero', messages: 'Mensajes y tareas programadas', public: 'Páginas y formularios públicos', deleted: 'Eliminado', new: 'Tablas y campos nuevos', other: 'Otros' },
    since: 'Cambios desde {when}',
    lost: { text: 'Deshacer perdería lo que se introdujo después de este cambio: {list}. No se cambió nada.', added: 'añadidos: {n}', changed: 'cambiados: {n}' },
    nothing: 'No cambió nada que importe a las personas.',
    history: 'Todos los cambios desde que se creó la aplicación ({when}), los más nuevos primero',
    step: {
      created: 'Se creó la aplicación.',
      view: 'Nueva lista guardada en {table}: {name}.',
      total: 'Nuevo total en {table}: {name}.',
      report: 'Nuevo informe: {name}.',
      calendar: 'Nuevo calendario de {table}.',
      print: 'Nuevo documento para imprimir de {table}.',
      views: 'Ahora se pueden guardar filtros propios en {table}.',
      bulk: 'Ahora se pueden cambiar muchos registros de {table} a la vez.',
      comments: 'Ahora se pueden dejar comentarios en {table}.',
      tasks: 'Ahora se pueden asignar tareas en {table}.',
      import: 'Se trajeron registros a {table} desde otro servicio.',
      ship: 'La aplicación se publicó en internet.',
      other: 'Cambiaron pantallas o totales; nadie obtuvo acceso nuevo.',
    },
    legend: '! revíselo con la persona (acceso nuevo, datos eliminados) · * dinero, mensajes, abierto a todos · - para información',
    role: (r) => `El rol «${r}»`,
    account: (k) => `Cada cuenta «${k}»`,
    visitors: 'Cualquier visitante',
    q: (s) => `«${s}»`,
    scope: { all: 'todos los registros', own: 'solo los suyos', id: 'solo su propio registro', col: 'los vinculados a él por {field}', rule: 'según la regla {name}' },
    act: { create: 'añadir', update: 'cambiar', delete: 'borrar', export: 'descargar', reassign: 'pasar a otra persona' },
    pay: { 'one-time': 'un pago cada uno', package: 'paquetes de créditos', subscription: 'un cargo mensual', balance: 'pago por partes' },
    type: { text: 'texto', email: 'un correo electrónico', number: 'un número', money: 'una cantidad de dinero', date: 'una fecha', datetime: 'una fecha y hora', bool: 'sí o no', choice: 'una opción de una lista', link: 'un vínculo a otro registro', file: 'un archivo', data: 'datos' },
    to: { owner: 'la persona a cargo' },
    unit: { m: ['minuto', 'minutos'], h: ['hora', 'horas'], d: ['día', 'días'], w: ['semana', 'semanas'], mo: ['mes', 'meses'] },
    before: '{n} antes de', after: '{n} después de', every: 'cada {n}', every1: { m: 'cada minuto', h: 'cada hora', d: 'cada día', w: 'cada semana', mo: 'cada mes' },
    where: { fly: 'Fly.io', server: 'un servidor', folder: 'una carpeta' },
    service: { payments: 'Pagos en línea', email: 'Envío de correo', telegram: 'Telegram', sms: 'SMS', backups: 'Copias de seguridad en la nube', servers: 'Un proveedor de servidores', webhooks: 'Secretos de webhooks' },
    adminsOnly: 'solo los administradores',
    everything: 'todos los campos',
    items: {
      see: '{who} ahora puede ver {table} ({scope}).',
      'see-export': '{who} ahora puede ver {table} ({scope}) y descargarlos como archivo.',
      'see-field': '{who} ahora puede ver el campo {field} de {table}.',
      scope: '{who} ahora ve más de {table}: {scope} (antes: {was}).',
      do: '{who} ahora puede {actions} registros de {table}.',
      export: '{who} ahora puede descargar {table} como archivo.',
      reassign: '{who} ahora puede pasar registros de {table} a otra persona.',
      'lose-see': '{who} ya no puede ver {table}.',
      'lose-do': '{who} ya no puede {actions} registros de {table}.',
      hide: '{who} ya no ve el campo {field} de {table}.',
      narrower: '{who} ahora ve menos de {table}: {scope} (antes: {was}).',
      'role-new': 'Rol nuevo: {name}.',
      'role-gone': 'Rol eliminado: {name}.',
      'account-new': 'Ahora pueden entrar personas de fuera de la empresa: cuentas {name}, cada una ligada a un registro de {table}.',
      'account-gone': 'Las cuentas {name} ya no pueden entrar.',
      signup: 'Ahora cualquiera puede crearse una cuenta {name}.',
      'admin-only-gone': '{name} ya no es solo para administradores.',
      'public-read': 'Cualquier visitante ahora ve {table}: {fields}.',
      'public-read-gone': 'Los visitantes ya no ven {table}.',
      'pay-new': '{table} ahora se puede pagar en línea ({kind}).',
      'pay-new-by': 'Las cuentas {name} ahora pueden pagar {table} en línea ({kind}).',
      'pay-changed': 'Cambió el pago de {table}: {kind}.',
      'pay-gone': '{table} ya no se puede pagar en línea.',
      'invoices-new': 'Nuevo: facturas para {table}, con PDF y enlace de pago.',
      'invoices-gone': 'Se quitaron las facturas.',
      'money-field-new': 'Nueva cantidad de dinero: {field} en {table}; la ven: {seen}.',
      'money-field-type': '{field} en {table} ahora es una cantidad de dinero.',
      'reminder-new': 'Nuevo recordatorio sobre {table}: a {to}, {when} {field}.',
      'reminder-gone': 'Recordatorio eliminado: {table}, {field}.',
      'job-new': 'Nueva tarea programada: {name}, {every}.',
      'job-gone': 'Tarea programada eliminada: {name}.',
      'channel-new': 'Los mensajes ahora pueden ir por {channel}.',
      'channel-gone': 'Los mensajes ya no van por {channel}.',
      'integration-new': '{service}: se añadieron claves a la configuración.',
      'integration-gone': '{service}: se quitaron claves de la configuración.',
      'page-new': 'Nueva página pública que cualquiera puede abrir: {title} ({path}).',
      'page-gone': 'Página pública eliminada: {title} ({path}).',
      'form-new': 'Ahora cualquiera puede enviar el formulario {title}; añade {table}.',
      'hook-new': 'Otro servicio ({name}) ahora puede añadir {table} por una dirección secreta.',
      'signin-new': 'Una página de acceso para las cuentas {name} está ahora abierta en internet.',
      'pay-links-new': 'Los enlaces de pago están abiertos: cualquiera con el enlace puede pagar.',
      'inbound-new': 'Telegram o SMS ahora pueden enviar mensajes a la aplicación.',
      'write-new': 'Nueva dirección pública que acepta datos de cualquiera: {path}.',
      'write-gone': 'Dirección pública eliminada: {path}.',
      'table-gone': 'Se eliminó la tabla {table}, con todo lo que guardaba.',
      'field-gone': 'Se eliminó el campo {field} de {table}, con lo que guardaba.',
      'table-new': 'Tabla nueva: {table}; la ven: {seen}.',
      'field-new': 'Campo nuevo {field} en {table}; lo ven: {seen}.',
      'field-required': '{field} en {table} ahora es obligatorio.',
      'field-type': '{field} en {table} ahora es {type}.',
      'deploy-new': 'La aplicación ahora se publica en {where}{domain}.',
      'deploy-gone': 'Destino de publicación eliminado: {name}.',
    },
  },
  de: {
    head: { access: 'Wer was sehen oder ändern darf', money: 'Geld', messages: 'Nachrichten und geplante Aufgaben', public: 'Öffentliche Seiten und Formulare', deleted: 'Gelöscht', new: 'Neue Tabellen und Felder', other: 'Sonstiges' },
    since: 'Änderungen seit {when}',
    lost: { text: 'Rückgängig machen würde verlieren, was nach dieser Änderung eingetragen wurde: {list}. Nichts wurde geändert.', added: 'hinzugefügt: {n}', changed: 'geändert: {n}' },
    nothing: 'Nichts hat sich geändert, was Menschen betrifft.',
    history: 'Alle Änderungen seit dem Anlegen der App ({when}), neueste zuerst',
    step: {
      created: 'Die App wurde angelegt.',
      view: 'Neue gespeicherte Liste in {table}: {name}.',
      total: 'Neue Summe in {table}: {name}.',
      report: 'Neuer Bericht: {name}.',
      calendar: 'Neuer Kalender für {table}.',
      print: 'Neues Druckdokument für {table}.',
      views: 'In {table} lassen sich jetzt eigene Filter speichern.',
      bulk: 'Viele Einträge in {table} lassen sich jetzt auf einmal ändern.',
      comments: 'In {table} lassen sich jetzt Kommentare schreiben.',
      tasks: 'In {table} lassen sich jetzt Aufgaben anlegen.',
      import: 'Einträge aus einem anderen Dienst wurden nach {table} übernommen.',
      ship: 'Die App wurde online gestellt.',
      other: 'Ansichten oder Summen haben sich geändert; niemand hat neuen Zugriff.',
    },
    legend: '! mit der Person besprechen (neuer Zugriff, gelöschte Daten) · * Geld, Nachrichten, für alle offen · - zur Information',
    role: (r) => `Die Rolle „${r}“`,
    account: (k) => `Jedes Konto „${k}“`,
    visitors: 'Jeder Besucher',
    q: (s) => `„${s}“`,
    scope: { all: 'alle Einträge', own: 'nur die eigenen', id: 'nur den eigenen Eintrag', col: 'die über {field} verknüpften', rule: 'nach der Regel {name}' },
    act: { create: 'hinzufügen', update: 'ändern', delete: 'löschen', export: 'herunterladen', reassign: 'an andere übergeben' },
    pay: { 'one-time': 'je eine Zahlung', package: 'Guthabenpakete', subscription: 'eine monatliche Abbuchung', balance: 'in Teilen bezahlt' },
    type: { text: 'ein Text', email: 'eine E-Mail-Adresse', number: 'eine Zahl', money: 'ein Geldbetrag', date: 'ein Datum', datetime: 'Datum und Uhrzeit', bool: 'ja oder nein', choice: 'eine Auswahl aus einer Liste', link: 'eine Verknüpfung zu einem anderen Eintrag', file: 'eine Datei', data: 'Daten' },
    to: { owner: 'die zuständige Person' },
    unit: { m: ['Minute', 'Minuten'], h: ['Stunde', 'Stunden'], d: ['Tag', 'Tage'], w: ['Woche', 'Wochen'], mo: ['Monat', 'Monate'] },
    before: '{n} vor', after: '{n} nach', every: 'alle {n}', every1: { m: 'jede Minute', h: 'jede Stunde', d: 'jeden Tag', w: 'jede Woche', mo: 'jeden Monat' },
    where: { fly: 'Fly.io', server: 'einen Server', folder: 'einen Ordner' },
    service: { payments: 'Online-Zahlungen', email: 'E-Mail-Versand', telegram: 'Telegram', sms: 'SMS', backups: 'Sicherungen in der Cloud', servers: 'Ein Server-Anbieter', webhooks: 'Webhook-Geheimnisse' },
    adminsOnly: 'nur Admins',
    everything: 'alle Felder',
    items: {
      see: '{who} kann jetzt {table} sehen ({scope}).',
      'see-export': '{who} kann jetzt {table} sehen ({scope}) und als Datei herunterladen.',
      'see-field': '{who} kann jetzt das Feld {field} in {table} sehen.',
      scope: '{who} sieht jetzt mehr von {table}: {scope} (vorher: {was}).',
      do: '{who} kann jetzt Einträge in {table} {actions}.',
      export: '{who} kann jetzt {table} als Datei herunterladen.',
      reassign: '{who} kann jetzt Einträge in {table} an andere übergeben.',
      'lose-see': '{who} kann {table} nicht mehr sehen.',
      'lose-do': '{who} kann Einträge in {table} nicht mehr {actions}.',
      hide: '{who} sieht das Feld {field} in {table} nicht mehr.',
      narrower: '{who} sieht jetzt weniger von {table}: {scope} (vorher: {was}).',
      'role-new': 'Neue Rolle: {name}.',
      'role-gone': 'Rolle entfernt: {name}.',
      'account-new': 'Personen außerhalb der Firma können sich jetzt anmelden: Konten {name}, jedes an einen Eintrag in {table} gebunden.',
      'account-gone': 'Konten {name} können sich nicht mehr anmelden.',
      signup: 'Jeder kann jetzt selbst ein Konto {name} anlegen.',
      'admin-only-gone': '{name} ist nicht mehr nur für Admins.',
      'public-read': 'Jeder Besucher sieht jetzt {table}: {fields}.',
      'public-read-gone': 'Besucher sehen {table} nicht mehr.',
      'pay-new': '{table} kann jetzt online bezahlt werden ({kind}).',
      'pay-new-by': 'Konten {name} können {table} jetzt online bezahlen ({kind}).',
      'pay-changed': 'Die Bezahlung von {table} hat sich geändert: {kind}.',
      'pay-gone': '{table} kann nicht mehr online bezahlt werden.',
      'invoices-new': 'Neu: Rechnungen für {table}, mit PDF und Zahlungslink.',
      'invoices-gone': 'Rechnungen wurden entfernt.',
      'money-field-new': 'Neuer Geldbetrag: {field} in {table}; sichtbar für: {seen}.',
      'money-field-type': '{field} in {table} ist jetzt ein Geldbetrag.',
      'reminder-new': 'Neue Erinnerung zu {table}: an {to}, {when} {field}.',
      'reminder-gone': 'Erinnerung entfernt: {table}, {field}.',
      'job-new': 'Neue geplante Aufgabe: {name}, {every}.',
      'job-gone': 'Geplante Aufgabe entfernt: {name}.',
      'channel-new': 'Nachrichten können jetzt per {channel} gehen.',
      'channel-gone': 'Nachrichten gehen nicht mehr per {channel}.',
      'integration-new': '{service}: Schlüssel wurden in die Einstellungen eingetragen.',
      'integration-gone': '{service}: Schlüssel wurden aus den Einstellungen entfernt.',
      'page-new': 'Neue öffentliche Seite, die jeder öffnen kann: {title} ({path}).',
      'page-gone': 'Öffentliche Seite entfernt: {title} ({path}).',
      'form-new': 'Jeder kann jetzt das Formular {title} senden; es legt {table} an.',
      'hook-new': 'Ein anderer Dienst ({name}) kann jetzt über eine geheime Adresse {table} anlegen.',
      'signin-new': 'Eine Anmeldeseite für Konten {name} ist jetzt im Internet offen.',
      'pay-links-new': 'Zahlungslinks sind offen: Jeder mit dem Link kann bezahlen.',
      'inbound-new': 'Telegram oder SMS können jetzt Nachrichten an die App senden.',
      'write-new': 'Neue öffentliche Adresse, die Daten von jedem annimmt: {path}.',
      'write-gone': 'Öffentliche Adresse entfernt: {path}.',
      'table-gone': 'Die Tabelle {table} wurde gelöscht, mit allem, was darin stand.',
      'field-gone': 'Das Feld {field} in {table} wurde gelöscht, mit allem, was darin stand.',
      'table-new': 'Neue Tabelle: {table}; sichtbar für: {seen}.',
      'field-new': 'Neues Feld {field} in {table}; sichtbar für: {seen}.',
      'field-required': '{field} in {table} ist jetzt Pflicht.',
      'field-type': '{field} in {table} ist jetzt {type}.',
      'deploy-new': 'Die App geht jetzt online auf {where}{domain}.',
      'deploy-gone': 'Veröffentlichungsziel entfernt: {name}.',
    },
  },
  pt: {
    head: { access: 'Quem pode ver ou mudar o quê', money: 'Dinheiro', messages: 'Mensagens e tarefas agendadas', public: 'Páginas e formulários públicos', deleted: 'Excluído', new: 'Tabelas e campos novos', other: 'Outros' },
    since: 'Mudanças desde {when}',
    lost: { text: 'Desfazer perderia o que foi registrado depois desta mudança: {list}. Nada foi alterado.', added: 'adicionados: {n}', changed: 'alterados: {n}' },
    nothing: 'Nada que importe às pessoas mudou.',
    history: 'Todas as mudanças desde que o aplicativo foi criado ({when}), as mais novas primeiro',
    step: {
      created: 'O aplicativo foi criado.',
      view: 'Nova lista salva em {table}: {name}.',
      total: 'Novo total em {table}: {name}.',
      report: 'Novo relatório: {name}.',
      calendar: 'Novo calendário de {table}.',
      print: 'Novo documento para imprimir de {table}.',
      views: 'Agora é possível salvar filtros próprios em {table}.',
      bulk: 'Agora é possível mudar muitos registros de {table} de uma vez.',
      comments: 'Agora é possível deixar comentários em {table}.',
      tasks: 'Agora é possível criar tarefas em {table}.',
      import: 'Registros de outro serviço foram trazidos para {table}.',
      ship: 'O aplicativo foi publicado na internet.',
      other: 'Telas ou totais mudaram; ninguém ganhou acesso novo.',
    },
    legend: '! confira com a pessoa (novo acesso, dados excluídos) · * dinheiro, mensagens, aberto a todos · - para informação',
    role: (r) => `A função «${r}»`,
    account: (k) => `Cada conta «${k}»`,
    visitors: 'Qualquer visitante',
    q: (s) => `«${s}»`,
    scope: { all: 'todos os registros', own: 'só os seus', id: 'só o próprio registro', col: 'os vinculados a ele por {field}', rule: 'pela regra {name}' },
    act: { create: 'adicionar', update: 'alterar', delete: 'excluir', export: 'baixar', reassign: 'passar a outra pessoa' },
    pay: { 'one-time': 'um pagamento cada', package: 'pacotes de créditos', subscription: 'uma cobrança mensal', balance: 'pago em partes' },
    type: { text: 'texto', email: 'um e-mail', number: 'um número', money: 'um valor em dinheiro', date: 'uma data', datetime: 'data e hora', bool: 'sim ou não', choice: 'uma escolha de uma lista', link: 'um vínculo a outro registro', file: 'um arquivo', data: 'dados' },
    to: { owner: 'a pessoa responsável' },
    unit: { m: ['minuto', 'minutos'], h: ['hora', 'horas'], d: ['dia', 'dias'], w: ['semana', 'semanas'], mo: ['mês', 'meses'] },
    before: '{n} antes de', after: '{n} depois de', every: 'a cada {n}', every1: { m: 'a cada minuto', h: 'a cada hora', d: 'todo dia', w: 'toda semana', mo: 'todo mês' },
    where: { fly: 'Fly.io', server: 'um servidor', folder: 'uma pasta' },
    service: { payments: 'Pagamentos online', email: 'Envio de e-mail', telegram: 'Telegram', sms: 'SMS', backups: 'Backups na nuvem', servers: 'Um provedor de servidores', webhooks: 'Segredos de webhooks' },
    adminsOnly: 'só os administradores',
    everything: 'todos os campos',
    items: {
      see: '{who} agora pode ver {table} ({scope}).',
      'see-export': '{who} agora pode ver {table} ({scope}) e baixá-los como arquivo.',
      'see-field': '{who} agora pode ver o campo {field} de {table}.',
      scope: '{who} agora vê mais de {table}: {scope} (antes: {was}).',
      do: '{who} agora pode {actions} registros de {table}.',
      export: '{who} agora pode baixar {table} como arquivo.',
      reassign: '{who} agora pode passar registros de {table} a outra pessoa.',
      'lose-see': '{who} não pode mais ver {table}.',
      'lose-do': '{who} não pode mais {actions} registros de {table}.',
      hide: '{who} não vê mais o campo {field} de {table}.',
      narrower: '{who} agora vê menos de {table}: {scope} (antes: {was}).',
      'role-new': 'Nova função: {name}.',
      'role-gone': 'Função removida: {name}.',
      'account-new': 'Pessoas de fora da empresa agora podem entrar: contas {name}, cada uma ligada a um registro de {table}.',
      'account-gone': 'As contas {name} não podem mais entrar.',
      signup: 'Agora qualquer pessoa pode criar sozinha uma conta {name}.',
      'admin-only-gone': '{name} não é mais só para administradores.',
      'public-read': 'Qualquer visitante agora vê {table}: {fields}.',
      'public-read-gone': 'Os visitantes não veem mais {table}.',
      'pay-new': '{table} agora pode ser pago online ({kind}).',
      'pay-new-by': 'As contas {name} agora podem pagar {table} online ({kind}).',
      'pay-changed': 'O pagamento de {table} mudou: {kind}.',
      'pay-gone': '{table} não pode mais ser pago online.',
      'invoices-new': 'Novo: faturas para {table}, com PDF e link de pagamento.',
      'invoices-gone': 'As faturas foram removidas.',
      'money-field-new': 'Novo valor em dinheiro: {field} em {table}; veem: {seen}.',
      'money-field-type': '{field} em {table} agora é um valor em dinheiro.',
      'reminder-new': 'Novo lembrete sobre {table}: para {to}, {when} {field}.',
      'reminder-gone': 'Lembrete removido: {table}, {field}.',
      'job-new': 'Nova tarefa agendada: {name}, {every}.',
      'job-gone': 'Tarefa agendada removida: {name}.',
      'channel-new': 'As mensagens agora podem ir por {channel}.',
      'channel-gone': 'As mensagens não vão mais por {channel}.',
      'integration-new': '{service}: chaves foram adicionadas às configurações.',
      'integration-gone': '{service}: chaves foram removidas das configurações.',
      'page-new': 'Nova página pública que qualquer um pode abrir: {title} ({path}).',
      'page-gone': 'Página pública removida: {title} ({path}).',
      'form-new': 'Agora qualquer um pode enviar o formulário {title}; ele adiciona {table}.',
      'hook-new': 'Outro serviço ({name}) agora pode adicionar {table} por um endereço secreto.',
      'signin-new': 'Uma página de entrada para as contas {name} agora está aberta na internet.',
      'pay-links-new': 'Os links de pagamento estão abertos: qualquer um com o link pode pagar.',
      'inbound-new': 'Telegram ou SMS agora podem enviar mensagens para o aplicativo.',
      'write-new': 'Novo endereço público que aceita dados de qualquer um: {path}.',
      'write-gone': 'Endereço público removido: {path}.',
      'table-gone': 'A tabela {table} foi excluída, com tudo o que guardava.',
      'field-gone': 'O campo {field} de {table} foi excluído, com o que guardava.',
      'table-new': 'Nova tabela: {table}; veem: {seen}.',
      'field-new': 'Novo campo {field} em {table}; veem: {seen}.',
      'field-required': '{field} em {table} agora é obrigatório.',
      'field-type': '{field} em {table} agora é {type}.',
      'deploy-new': 'O aplicativo agora é publicado em {where}{domain}.',
      'deploy-gone': 'Destino de publicação removido: {name}.',
    },
  },
  fr: {
    head: { access: 'Qui peut voir ou modifier quoi', money: 'Argent', messages: 'Messages et tâches planifiées', public: 'Pages et formulaires publics', deleted: 'Supprimé', new: 'Nouvelles tables et nouveaux champs', other: 'Autres' },
    since: 'Changements depuis {when}',
    lost: { text: 'Annuler perdrait ce qui a été saisi après ce changement : {list}. Rien n’a été modifié.', added: 'ajoutés : {n}', changed: 'modifiés : {n}' },
    nothing: 'Rien d’important pour les gens n’a changé.',
    history: 'Toutes les modifications depuis la création de l’application ({when}), les plus récentes d’abord',
    step: {
      created: 'L’application a été créée.',
      view: 'Nouvelle liste enregistrée dans {table} : {name}.',
      total: 'Nouveau total dans {table} : {name}.',
      report: 'Nouveau rapport : {name}.',
      calendar: 'Nouveau calendrier de {table}.',
      print: 'Nouveau document à imprimer pour {table}.',
      views: 'On peut maintenant enregistrer ses propres filtres dans {table}.',
      bulk: 'On peut maintenant modifier plusieurs {table} à la fois.',
      comments: 'On peut maintenant laisser des commentaires dans {table}.',
      tasks: 'On peut maintenant créer des tâches dans {table}.',
      import: 'Des enregistrements d’un autre service ont été importés dans {table}.',
      ship: 'L’application a été mise en ligne.',
      other: 'Des écrans ou des totaux ont changé ; personne n’a obtenu de nouvel accès.',
    },
    legend: '! à voir avec la personne (nouvel accès, données supprimées) · * argent, messages, ouvert à tous · - pour information',
    role: (r) => `Le rôle « ${r} »`,
    account: (k) => `Chaque compte « ${k} »`,
    visitors: 'Tout visiteur',
    q: (s) => `« ${s} »`,
    scope: { all: 'toutes les fiches', own: 'seulement les siennes', id: 'seulement sa propre fiche', col: 'celles liées à lui par {field}', rule: 'selon la règle {name}' },
    act: { create: 'ajouter', update: 'modifier', delete: 'supprimer', export: 'télécharger', reassign: 'confier à une autre personne' },
    pay: { 'one-time': 'un paiement chacun', package: 'des forfaits de crédits', subscription: 'un prélèvement mensuel', balance: 'payé en plusieurs fois' },
    type: { text: 'un texte', email: 'une adresse e-mail', number: 'un nombre', money: 'un montant', date: 'une date', datetime: 'une date et une heure', bool: 'oui ou non', choice: 'un choix dans une liste', link: 'un lien vers une autre fiche', file: 'un fichier', data: 'des données' },
    to: { owner: 'la personne responsable' },
    unit: { m: ['minute', 'minutes'], h: ['heure', 'heures'], d: ['jour', 'jours'], w: ['semaine', 'semaines'], mo: ['mois', 'mois'] },
    before: '{n} avant', after: '{n} après', every: 'toutes les {n}', every1: { m: 'chaque minute', h: 'chaque heure', d: 'chaque jour', w: 'chaque semaine', mo: 'chaque mois' },
    where: { fly: 'Fly.io', server: 'un serveur', folder: 'un dossier' },
    service: { payments: 'Paiements en ligne', email: 'Envoi d’e-mails', telegram: 'Telegram', sms: 'SMS', backups: 'Sauvegardes dans le cloud', servers: 'Un hébergeur de serveurs', webhooks: 'Secrets des webhooks' },
    adminsOnly: 'seulement les admins',
    everything: 'tous les champs',
    items: {
      see: '{who} peut maintenant voir {table} ({scope}).',
      'see-export': '{who} peut maintenant voir {table} ({scope}) et les télécharger dans un fichier.',
      'see-field': '{who} peut maintenant voir le champ {field} de {table}.',
      scope: '{who} voit maintenant plus de {table} : {scope} (avant : {was}).',
      do: '{who} peut maintenant {actions} des fiches de {table}.',
      export: '{who} peut maintenant télécharger {table} dans un fichier.',
      reassign: '{who} peut maintenant confier des fiches de {table} à une autre personne.',
      'lose-see': '{who} ne peut plus voir {table}.',
      'lose-do': '{who} ne peut plus {actions} des fiches de {table}.',
      hide: '{who} ne voit plus le champ {field} de {table}.',
      narrower: '{who} voit maintenant moins de {table} : {scope} (avant : {was}).',
      'role-new': 'Nouveau rôle : {name}.',
      'role-gone': 'Rôle supprimé : {name}.',
      'account-new': 'Des personnes extérieures peuvent maintenant se connecter : comptes {name}, chacun lié à une fiche de {table}.',
      'account-gone': 'Les comptes {name} ne peuvent plus se connecter.',
      signup: 'Tout le monde peut maintenant créer soi-même un compte {name}.',
      'admin-only-gone': '{name} n’est plus réservé aux admins.',
      'public-read': 'Tout visiteur voit maintenant {table} : {fields}.',
      'public-read-gone': 'Les visiteurs ne voient plus {table}.',
      'pay-new': '{table} peut maintenant être payé en ligne ({kind}).',
      'pay-new-by': 'Les comptes {name} peuvent maintenant payer {table} en ligne ({kind}).',
      'pay-changed': 'Le paiement de {table} a changé : {kind}.',
      'pay-gone': '{table} ne peut plus être payé en ligne.',
      'invoices-new': 'Nouveau : des factures pour {table}, avec un PDF et un lien de paiement.',
      'invoices-gone': 'Les factures ont été retirées.',
      'money-field-new': 'Nouveau montant : {field} dans {table} ; visible par : {seen}.',
      'money-field-type': '{field} dans {table} est maintenant un montant.',
      'reminder-new': 'Nouveau rappel sur {table} : à {to}, {when} {field}.',
      'reminder-gone': 'Rappel supprimé : {table}, {field}.',
      'job-new': 'Nouvelle tâche planifiée : {name}, {every}.',
      'job-gone': 'Tâche planifiée supprimée : {name}.',
      'channel-new': 'Les messages peuvent maintenant partir par {channel}.',
      'channel-gone': 'Les messages ne partent plus par {channel}.',
      'integration-new': '{service} : des clés ont été ajoutées aux réglages.',
      'integration-gone': '{service} : des clés ont été retirées des réglages.',
      'page-new': 'Nouvelle page publique que tout le monde peut ouvrir : {title} ({path}).',
      'page-gone': 'Page publique supprimée : {title} ({path}).',
      'form-new': 'Tout le monde peut maintenant envoyer le formulaire {title} ; il ajoute {table}.',
      'hook-new': 'Un autre service ({name}) peut maintenant ajouter {table} par une adresse secrète.',
      'signin-new': 'Une page de connexion pour les comptes {name} est maintenant ouverte sur internet.',
      'pay-links-new': 'Les liens de paiement sont ouverts : toute personne ayant le lien peut payer.',
      'inbound-new': 'Telegram ou les SMS peuvent maintenant envoyer des messages à l’application.',
      'write-new': 'Nouvelle adresse publique qui accepte des données de tout le monde : {path}.',
      'write-gone': 'Adresse publique supprimée : {path}.',
      'table-gone': 'La table {table} a été supprimée, avec tout ce qu’elle contenait.',
      'field-gone': 'Le champ {field} de {table} a été supprimé, avec ce qu’il contenait.',
      'table-new': 'Nouvelle table : {table} ; visible par : {seen}.',
      'field-new': 'Nouveau champ {field} dans {table} ; visible par : {seen}.',
      'field-required': '{field} dans {table} est maintenant obligatoire.',
      'field-type': '{field} dans {table} est maintenant {type}.',
      'deploy-new': 'L’application est maintenant mise en ligne sur {where}{domain}.',
      'deploy-gone': 'Cible de mise en ligne supprimée : {name}.',
    },
  },
}

/** Where each item goes and how risky it is. */
const KIND = {
  see: ['access', 'risky'], 'see-export': ['access', 'risky'], 'see-field': ['access', 'risky'], scope: ['access', 'risky'], do: ['access', 'risky'], export: ['access', 'risky'], reassign: ['access', 'risky'],
  'account-new': ['access', 'risky'], signup: ['access', 'risky'], 'admin-only-gone': ['access', 'risky'], 'public-read': ['access', 'risky'],
  'lose-see': ['access', 'info'], 'lose-do': ['access', 'info'], hide: ['access', 'info'], narrower: ['access', 'info'], 'role-new': ['access', 'attention'], 'role-gone': ['access', 'info'], 'account-gone': ['access', 'info'], 'public-read-gone': ['access', 'info'],
  'pay-new': ['money', 'attention'], 'pay-new-by': ['money', 'attention'], 'pay-changed': ['money', 'attention'], 'pay-gone': ['money', 'attention'], 'invoices-new': ['money', 'attention'], 'invoices-gone': ['money', 'attention'], 'money-field-new': ['money', 'attention'], 'money-field-type': ['money', 'attention'],
  'reminder-new': ['messages', 'attention'], 'reminder-gone': ['messages', 'info'], 'job-new': ['messages', 'attention'], 'job-gone': ['messages', 'info'], 'channel-new': ['messages', 'attention'], 'channel-gone': ['messages', 'info'],
  'page-new': ['public', 'attention'], 'page-gone': ['public', 'info'], 'form-new': ['public', 'attention'], 'hook-new': ['public', 'attention'], 'signin-new': ['public', 'attention'], 'pay-links-new': ['public', 'attention'], 'inbound-new': ['public', 'attention'], 'write-new': ['public', 'attention'], 'write-gone': ['public', 'info'],
  'table-gone': ['deleted', 'risky'], 'field-gone': ['deleted', 'risky'],
  'table-new': ['new', 'info'], 'field-new': ['new', 'info'], 'field-required': ['new', 'info'], 'field-type': ['new', 'info'],
  'deploy-new': ['other', 'info'], 'deploy-gone': ['other', 'info'],
}
const SERVICE_GROUP = { payments: 'money', email: 'messages', telegram: 'messages', sms: 'messages' }

function cap(s) {
  return s.charAt(0).toUpperCase() + s.slice(1)
}
function plural(s) {
  if (/(s|x|ch|sh)$/.test(s)) return `${s}es`
  if (/[^aeiou]y$/.test(s)) return `${s.slice(0, -1)}ies`
  return `${s}s`
}
const fill = (text, p) => text.replace(/\{(\w+)\}/g, (all, k) => (p[k] === undefined ? all : String(p[k])))

/** "1d" → "1 day" in lang ({ n: 1, unit: 'd' } for every1). */
function duration(W, lang, spec) {
  const m = String(spec ?? '').match(/^(\d+)(mo|m|h|d|w)$/)
  if (!m) return { text: String(spec ?? ''), one: false }
  const n = Number(m[1])
  const forms = W.unit[m[2]]
  let word = forms[n === 1 ? 0 : 1]
  if (lang === 'ru') {
    const t = n % 10
    const h = n % 100
    word = t === 1 && h !== 11 ? forms[0] : t >= 2 && t <= 4 && (h < 12 || h > 14) ? forms[1] : forms[2]
  }
  return { text: `${n} ${word}`, one: n === 1, unit: m[2] }
}

/**
 * The difference between two models as items in `lang`: [{ group, risk, code, text }], most important first.
 * dict: the app's dictionary (English → lang) for labels.
 */
export function describeChanges(before, after, { lang = 'en', dict = {} } = {}) {
  const W = WORDS[lang] ?? WORDS.en
  const L = (s) => W.q(dict[s] ?? s)
  const list = (xs) => (xs.length ? new Intl.ListFormat(lang, { type: 'conjunction' }).format(xs) : '')
  const out = []
  const add = (code, p = {}, group = null) => out.push({ group: group ?? KIND[code][0], risk: KIND[code][1], code, p })
  const tableOf = (exp) => after.tables[exp] ?? before.tables[exp]
  const tLabel = (exp) => L(tableOf(exp)?.label ?? exp)
  const fLabel = (exp, key) => L(after.tables[exp]?.fields[key]?.label ?? before.tables[exp]?.fields[key]?.label ?? key)
  // Inside a sentence: "seen by die Rolle „Praktikant“", not "Die Rolle"; English keeps "Managers".
  const lower = (s) => (lang === 'en' ? s : s.charAt(0).toLowerCase() + s.slice(1))
  const kindName = (k) => (lang === 'en' ? cap(k) : W.q(dict[cap(k)] ?? k))
  const roleName = (r) => (lang === 'en' ? W.role(r) : W.q(dict[r] ?? r))
  const who = (actor) => (actor.startsWith('account:') ? W.account(dict[cap(actor.slice(8))] ?? actor.slice(8)) : lang === 'en' ? W.role(actor) : W.role(dict[actor] ?? actor))
  const scopeOf = (exp, r) => {
    if (r.rows === 'all') return W.scope.all
    if (r.rows === 'own') return W.scope.own
    if (r.rows === 'id') return W.scope.id
    const f = after.tables[exp]?.fields[r.rows] ?? before.tables[exp]?.fields[r.rows]
    return f ? fill(W.scope.col, { field: L(f.label) }) : fill(W.scope.rule, { name: r.rows })
  }
  const breadth = (r) => (r.rows === 'all' ? 2 : 1)
  const actorsOf = (m) => [...m.roles, ...Object.keys(m.accounts).map((k) => `account:${k}`)]
  const actors = [...new Set([...actorsOf(before), ...actorsOf(after)])]
  const seenBy = (exp, key) => {
    const t = after.tables[exp]
    const names = Object.entries(t.access)
      .filter(([a, r]) => a !== 'admin' && r.can.includes('read') && !(key && r.hide?.includes(key)))
      .map(([a, r]) => `${lower(who(a))} (${scopeOf(exp, r)})`)
    if (t.public && (!key || t.public.includes('*') || t.public.includes(key))) names.push(lower(W.visitors))
    return names.length ? list(names) : W.adminsOnly
  }

  // Roles and kinds of accounts that came or went.
  for (const r of after.roles) if (!before.roles.includes(r)) add('role-new', { name: roleName(r) })
  for (const r of before.roles) if (!after.roles.includes(r)) add('role-gone', { name: roleName(r) })
  for (const [k, a] of Object.entries(after.accounts)) {
    if (!before.accounts[k]) add('account-new', { who: who(`account:${k}`), name: kindName(k), table: tLabel(a.record) })
    if (a.signup && !before.accounts[k]?.signup) add('signup', { who: who(`account:${k}`), name: kindName(k) })
  }
  for (const k of Object.keys(before.accounts)) if (!after.accounts[k]) add('account-gone', { who: who(`account:${k}`), name: kindName(k) })
  for (const name of before.adminOnly) if (!after.adminOnly.includes(name)) add('admin-only-gone', { name: L(after.public.pages.find((p) => p.path === `/${name}`)?.title ?? cap(name)) })

  // Access to each table that exists on both sides and on new tables.
  const exps = Object.keys(after.tables).filter((e) => !(after.tables[e].system && e !== 'users'))
  for (const exp of exps) {
    const isNew = !before.tables[exp]
    for (const actor of actors) {
      if (actor === 'admin') continue
      const a = after.tables[exp].access[actor]
      const b = isNew ? null : before.tables[exp].access[actor]
      // A new table goes to managers by design; anyone else seeing it is said on its own line.
      if (isNew && (actor === 'manager' || !a)) continue
      if (!a && !b) continue
      const p = { who: who(actor), table: tLabel(exp) }
      if (!a?.can.includes('read')) {
        if (b?.can.includes('read')) add('lose-see', p)
        continue
      }
      if (!b?.can.includes('read')) add(a.can.includes('export') ? 'see-export' : 'see', { ...p, scope: scopeOf(exp, a) })
      else if (b.rows !== a.rows) {
        add(breadth(a) < breadth(b) ? 'narrower' : 'scope', { ...p, scope: scopeOf(exp, a), was: scopeOf(exp, b) })
      }
      const gained = a.can.filter((x) => !b?.can.includes(x))
      const lost = (b?.can ?? []).filter((x) => !a.can.includes(x) && x !== 'read')
      const edits = gained.filter((x) => ['create', 'update', 'delete'].includes(x))
      if (edits.length) add('do', { ...p, actions: list(edits.map((x) => W.act[x])) })
      if (gained.includes('export') && b?.can.includes('read')) add('export', p)
      if (gained.includes('reassign')) add('reassign', p)
      if (lost.length) add('lose-do', { ...p, actions: list(lost.map((x) => W.act[x])) })
      if (b?.can.includes('read')) {
        for (const f of b.hide ?? []) if (!a.hide?.includes(f) && after.tables[exp].fields[f]) add('see-field', { ...p, field: fLabel(exp, f) })
        for (const f of a.hide ?? []) if (!b.hide?.includes(f) && before.tables[exp].fields[f]) add('hide', { ...p, field: fLabel(exp, f) })
        // A new field of a table this role or account kind reads: it sees it unless hidden (managers: said in "seen by").
        if (actor !== 'manager') for (const f of Object.keys(after.tables[exp].fields)) if (!before.tables[exp].fields[f] && !a.hide?.includes(f)) add('see-field', { ...p, field: fLabel(exp, f) })
      }
    }
    // Visitors (// crmrails:public-read).
    const pa = after.tables[exp].public
    const pb = isNew ? null : before.tables[exp].public
    if (pa) {
      const newFields = pa.includes('*') ? (pb?.includes('*') ? [] : ['*']) : pa.filter((f) => !pb?.includes(f) && !pb?.includes('*'))
      if (newFields.length) add('public-read', { table: tLabel(exp), fields: newFields.includes('*') ? W.everything : list(newFields.map((f) => fLabel(exp, f))) })
    } else if (pb) add('public-read-gone', { table: tLabel(exp) })
  }

  // Money.
  for (const [table, p] of Object.entries(after.payments)) {
    const was = before.payments[table]
    const kind = W.pay[p.kind] ?? p.kind
    if (!was) add(p.for && p.for !== 'owner' ? 'pay-new-by' : 'pay-new', { table: tLabel(table), kind, who: p.for && p.for !== 'owner' ? who(`account:${p.for}`) : '', name: p.for ? kindName(p.for) : '' })
    else if (was.kind !== p.kind || was.amount !== p.amount || was.for !== p.for) add('pay-changed', { table: tLabel(table), kind })
  }
  for (const table of Object.keys(before.payments)) if (!after.payments[table]) add('pay-gone', { table: tLabel(table) })
  if (after.invoices && !before.invoices) add('invoices-new', { table: tLabel(after.invoices.customer) })
  if (!after.invoices && before.invoices) add('invoices-gone')

  // Messages and scheduled work.
  const jobKey = (j) => `${j.kind}:${j.name}`
  const jobsBefore = new Set(before.jobs.map(jobKey))
  const jobsAfter = new Set(after.jobs.map(jobKey))
  for (const j of after.jobs) {
    if (jobsBefore.has(jobKey(j))) continue
    if (j.kind === 'reminder' && j.table) {
      const d = duration(W, lang, j.before ?? j.after)
      const toField = j.to && j.to !== 'owner' ? (after.tables[j.table]?.fields[j.to] ? fLabel(j.table, j.to) : L(cap(j.to.replace(/Id$/, '')))) : W.to.owner
      add('reminder-new', { table: tLabel(j.table), to: toField, when: fill(j.before ? W.before : W.after, { n: d.text }), field: fLabel(j.table, j.field) })
    } else {
      const d = duration(W, lang, j.every)
      add('job-new', { name: j.name, every: d.one ? W.every1[d.unit] : j.every ? fill(W.every, { n: d.text }) : '' })
    }
  }
  for (const j of before.jobs) {
    if (jobsAfter.has(jobKey(j))) continue
    if (j.kind === 'reminder' && j.table) add('reminder-gone', { table: tLabel(j.table), field: fLabel(j.table, j.field) })
    else add('job-gone', { name: j.name })
  }
  const channelName = (c) => ({ telegram: 'Telegram', sms: 'SMS', email: 'e-mail' })[c] ?? c
  for (const c of after.messages.channels) if (!before.messages.channels.includes(c)) add('channel-new', { channel: channelName(c) })
  for (const c of before.messages.channels) if (!after.messages.channels.includes(c)) add('channel-gone', { channel: channelName(c) })
  if (after.integrations && before.integrations) {
    for (const s of Object.keys(after.integrations)) if (!before.integrations[s]) out.push({ group: SERVICE_GROUP[s] ?? 'other', risk: SERVICE_GROUP[s] ? 'attention' : 'info', code: 'integration-new', p: { service: W.service[s] ?? s } })
    for (const s of Object.keys(before.integrations)) if (!after.integrations[s]) out.push({ group: SERVICE_GROUP[s] ?? 'other', risk: 'info', code: 'integration-gone', p: { service: W.service[s] ?? s } })
  }

  // Public pages and what anyone may send.
  const pagePath = (path) => `/#${path}`
  for (const pg of after.public.pages) if (!before.public.pages.some((x) => x.path === pg.path)) add('page-new', { title: L(pg.title), path: pagePath(pg.path) })
  for (const pg of before.public.pages) if (!after.public.pages.some((x) => x.path === pg.path)) add('page-gone', { title: L(pg.title), path: pagePath(pg.path) })
  for (const w of after.public.writes) {
    if (before.public.writes.some((x) => x.file === w.file)) continue
    if (w.what === 'form') add('form-new', { title: L(after.public.pages.find((p) => p.path === `/${w.form}`)?.title ?? w.form), table: tLabel(w.table) })
    else if (w.what === 'hook' && w.table) add('hook-new', { name: w.source, table: tLabel(w.table) })
    else if (w.what === 'signin' && w.account) add('signin-new', { who: who(`account:${w.account}`), name: kindName(w.account) })
    else if (w.what === 'pay') add('pay-links-new')
    else if (w.what === 'messages') add('inbound-new')
    else add('write-new', { path: w.path ?? w.file })
  }
  for (const w of before.public.writes) if (!after.public.writes.some((x) => x.file === w.file)) add('write-gone', { path: w.path ?? w.file })

  // Tables and fields: deleted ones (their data goes with them), new ones, changed ones.
  for (const [exp, t] of Object.entries(before.tables)) if (!after.tables[exp] && !t.system) add('table-gone', { table: tLabel(exp) })
  for (const [exp, t] of Object.entries(after.tables)) {
    const was = before.tables[exp]
    if (!was) {
      if (!t.system) add('table-new', { table: tLabel(exp), seen: seenBy(exp) })
      continue
    }
    if (t.system && exp !== 'users') continue
    for (const key of Object.keys(was.fields)) if (!t.fields[key]) add('field-gone', { table: tLabel(exp), field: fLabel(exp, key) })
    for (const [key, f] of Object.entries(t.fields)) {
      const old = was.fields[key]
      if (!old) {
        add(f.type === 'money' ? 'money-field-new' : 'field-new', { table: tLabel(exp), field: fLabel(exp, key), seen: seenBy(exp, key) })
        continue
      }
      if (old.type !== f.type) {
        if (f.type === 'money') add('money-field-type', { table: tLabel(exp), field: fLabel(exp, key) })
        else add('field-type', { table: tLabel(exp), field: fLabel(exp, key), type: W.type[f.type] ?? f.type })
      }
      if (f.required && !old.required) add('field-required', { table: tLabel(exp), field: fLabel(exp, key) })
    }
  }

  // Where the app goes online.
  for (const d of after.deploy) if (!before.deploy.some((x) => x.name === d.name && x.kind === d.kind)) add('deploy-new', { where: W.where[d.kind] ?? d.kind, domain: d.domain ? ` (${d.domain})` : '' })
  for (const d of before.deploy) if (!after.deploy.some((x) => x.name === d.name)) add('deploy-gone', { name: d.name })

  const items = out.map((x) => ({ group: x.group, risk: x.risk, code: x.code, text: fill(W.items[x.code], x.p) }))
  // Most important first: by group, then risky before the rest; the order found inside each.
  const seen = new Set()
  return items
    .map((x, i) => ({ x, i }))
    .sort((a, b) => GROUPS.indexOf(a.x.group) - GROUPS.indexOf(b.x.group) || RISKS.indexOf(a.x.risk) - RISKS.indexOf(b.x.risk) || a.i - b.i)
    .map(({ x }) => x)
    .filter((x) => (seen.has(x.text) ? false : (seen.add(x.text), true)))
}

/** Words of an export name: 'openBalance' → 'open balance'. */
const words = (s) => String(s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase()

/**
 * A change that touched nobody's access, money or tables (a saved list, a total, a report…), in plain words from the note
 * of the snapshot taken before it; null when it says nothing (a snapshot taken by hand). model: the app after the change,
 * for the names of tables; dict: the app's dictionary.
 */
export function stepWords(note, model, { lang = 'en', dict = {} } = {}) {
  const W = WORDS[lang] ?? WORDS.en
  const table = (exp) => {
    const label = model?.tables?.[exp]?.label ?? model?.tables?.[Object.keys(model?.tables ?? {}).find((e) => model.tables[e].sql === exp) ?? '']?.label ?? cap(words(exp))
    return W.q(dict[label] ?? label)
  }
  const n = String(note ?? '').trim()
  const say = (key, p = {}) => ({ group: 'other', risk: 'info', code: `step-${key}`, text: fill(W.step[key], p) })
  if (n === 'created') return say('created')
  let m
  if ((m = /^before add view (\w+) (\S+)/.exec(n))) return say('view', { table: table(m[1]), name: W.q(words(m[2])) })
  if ((m = /^before add total (\w+)\.(\w+)/.exec(n))) return say('total', { table: table(m[1]), name: W.q(words(m[2])) })
  if ((m = /^before add report (\S+)/.exec(n))) return say('report', { name: W.q(words(m[1])) })
  if ((m = /^before add calendar (\w+)\./.exec(n))) return say('calendar', { table: table(m[1]) })
  if ((m = /^before add print (\w+)/.exec(n))) return say('print', { table: table(m[1]) })
  if ((m = /^before add (views|bulk|comments) (\w+)/.exec(n))) return say(m[1], { table: table(m[2]) })
  if ((m = /^before add tasks --on (\w+)/.exec(n))) return say('tasks', { table: table(m[1]) })
  if ((m = /^before import (\w+)/.exec(n))) return say('import', { table: table(m[1]) })
  if (/^ship /.test(n)) return say('ship')
  if (/^before add /.test(n)) return say('other')
  return null
}

/** The items as text for the terminal: a heading per group, a mark per item, the legend. */
export function renderChanges(items, { lang = 'en', since = '' } = {}) {
  const W = WORDS[lang] ?? WORDS.en
  const lines = []
  if (since) lines.push(fill(W.since, { when: since }), '')
  if (!items.length) {
    lines.push(W.nothing)
    return lines.join('\n')
  }
  for (const g of GROUPS) {
    const of = items.filter((x) => x.group === g)
    if (!of.length) continue
    lines.push(W.head[g])
    for (const x of of) lines.push(`  ${MARK[x.risk]} ${x.text}`)
    lines.push('')
  }
  lines.push(W.legend)
  return lines.join('\n')
}

/**
 * What undo would lose, in the app's language: "Undo would lose what was entered after this change: Clients (2 added),
 * Visits (1 changed)." lost: [{ table: <SQL name>, added, changed }] from dataSince (src/commands/snapshot.mjs). Counts and
 * table names only, never the rows.
 */
export function lossWords(root, lost) {
  const lang = loadConfig(root).lang ?? 'en'
  const W = WORDS[lang] ?? WORDS.en
  let tables = {}
  try {
    tables = modelsOf(root).current.tables
  } catch {}
  const dict = dictionary(root, lang)
  const label = (sql) => {
    const t = Object.values(tables).find((x) => x.sql === sql)
    return W.q(dict[t?.label] ?? t?.label ?? sql)
  }
  const parts = lost.map((x) => `${label(x.table)} (${[x.added ? fill(W.lost.added, { n: x.added }) : null, x.changed ? fill(W.lost.changed, { n: x.changed }) : null].filter(Boolean).join(', ')})`)
  return fill(W.lost.text, { list: parts.join(', ') })
}
