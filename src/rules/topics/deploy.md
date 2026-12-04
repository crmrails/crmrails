# Putting the app online

- Once: `bunx crmrails ship init root@<ip> --domain <domain>` (the user gives the server and adds an SSH key with `ssh-copy-id`). Server secrets go in `.env.production` here; ship uploads it and never prints it.
- Every update: `bunx crmrails ship` — check, snapshot of code and data, upload, back up the server database, switch, health check; if anything fails it rolls code and data back by itself and prints why. `--dry-run` shows the commands only.
- `bunx crmrails ship rollback` goes back to the previous release (code only). `ship rollback --data` also restores the data and LOSES what was entered since the deploy: ask the user first, in plain words.
- `bunx crmrails ship backup [--pull]` backs up now (`--pull` copies it here); `ship status` shows what runs.
- Reminders and jobs (app/jobs) run inside the app's service; uploaded files live in `shared/uploads` on the server, kept across deploys and backed up daily.
