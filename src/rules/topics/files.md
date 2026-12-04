# Files: contracts, scans, photos

    bunx crmrails add entity matters title:text:required contract:file:types=pdf photos:file:many:types=images:max=5mb

- `name:file` holds one file, `name:file:many` up to 20 (`MAX_FILES` in the API file). `:types=` takes pdf, jpg, png, webp, gif, txt, csv or `images` (default: pdf and images); `:max=` a size like `10mb` or `500kb` (default 10mb, at most 100mb). A file field is never required or unique.
- The column is JSON `{ path, name, mime, size }` (a list for `many`); the bytes are under `UPLOADS_DIR` (default `./uploads`, git-ignored; ship keeps them in `shared/uploads`). The type comes from the file's first bytes (`saveUpload` in `app/api/_files.ts`): a program renamed to `.pdf` is refused with 415. txt and csv have no signature and always download.
- Routes, per field: `GET /api/<plural>/:id/<field>` (`/:id/<field>/:n` for many) sends the file with the same filter as `GET /:id`; `POST` (multipart, the form field `file`) replaces the file or adds one; `DELETE` removes it. Changing files needs the right to change the row (owned: its owner or an admin; `--shared`: its creator or an admin). Deleting the row deletes its files.
- Pages: the list shows the file (a small preview for images, else its name), the record page shows every file with Remove and a picker that uploads at once (`FileLink`, `FileField` in `app/ui/kit.tsx`). Files are added after the row exists, not in the "New record" form.
- Never serve `UPLOADS_DIR` statically and never put a file path in a public route. `check` plants a file in every column marked `// crmrails:files: <table>.<column>` (`[]` after a list) in app/db and calls every GET route with a path parameter as manager B, a visitor and (with the portal pack) another customer; it fails if one gets the bytes. A column you add by hand gets that marker too.
- A file field cannot be on a `--ledger` entity (a ledger row never changes) and visitors cannot upload through `add form`; a public upload is hand-written with `rateLimit(...)`.
- `crmrails import` skips file columns.
