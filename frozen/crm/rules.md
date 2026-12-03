## Pack: crm

| What | Where |
|---|---|
| Tables `companies`, `contacts`, `deals`, `activities`; `DEAL_STAGES` | `app/db/crm.ts` |
| Endpoints | `app/api/companies.ts`, `contacts.ts`, `deals.ts`, `activity.ts` |
| Shared rules (`assertCompany`, `assertContact`, `logActivity`; re-exports `visibleTo`, `notFound`, `assertVisible` from `_owned.ts`) | `app/api/_crm.ts` |
| CSV helpers | `app/api/_csv.ts` |
| Pages | `app/ui/pages/Deals.tsx` (kanban), `Contacts.tsx`, `ContactCard.tsx` (`/#/contacts/<id>`), `Companies.tsx`, `Activity.tsx` |
| Record endpoints | `GET /api/contacts/:id`, `GET /api/companies/:id`, `GET /api/deals?contactId=`, `GET /api/activity?entity=contact&entityId=` |
| Tests (manager isolation, link check, record pages) | `app/test/crm.test.ts` |
| Public web form → contact + lead deal (owned by the first admin) | `app/api/leads.ts`, `app/ui/pages/ContactUs.tsx` at `/#/contact-us` |

Rules for CRM code:

- **Ownership.** Every CRM record has `ownerId`. Every query must include `visibleTo(user, table.ownerId)` — admins see everything, managers only their own. New CRM tables get `ownerId` too.
- **Links are checked.** Before saving a `companyId` / `contactId`, call `assertCompany` / `assertContact`, so nobody links to a record they cannot see.
- **Every change is logged** with `logActivity(user, entity, id, action, summary)`; `entity` is the singular name (`'car'`), any string.
- **Deleting a parent with children** (`onDelete: 'restrict'`) answers 409 "this record still has linked records". Existing links in `deals` use `set null`: deleting a contact clears `contactId` on its deals.
- **Money** is `amountCents` (integer). Show it with `money()` from the kit; convert input with `Math.round(value * 100)`.
- **Stages** live in `DEAL_STAGES` in `app/db/crm.ts`; the kanban reads them from there. Renaming or removing a stage is a data change: existing deals keep the old value, so ask the user what to do with them first.

### Recipe: add a field (e.g. "position" on contacts)

1. `app/db/crm.ts` — `position: text('position'),` in `contacts`.
2. `bunx crmrails db`
3. `app/api/contacts.ts` — add `position: z.string().optional()` to `input`; add it to the CSV export/import if the user wants it there.
4. `app/ui/pages/Contacts.tsx` — a column in the table and a `Field` in the form.
5. `bunx crmrails check`
