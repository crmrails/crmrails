Template UI files as crmrails 0.4 wrote them, at their template paths. `ensureTheme` (src/lib/upgrade.mjs) replaces an app's
file with the new template version only when the app's copy is byte-identical to the one here (the app never edited it),
and removes these stock rules from an old `app/ui/styles.css`. Not copied into apps.
