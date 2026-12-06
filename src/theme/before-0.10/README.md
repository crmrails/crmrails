Template UI files as crmrails 0.9 wrote them. `ensureFirstLook` (src/lib/upgrade.mjs) gives an app the 0.10 home page,
account and team pages, the kit's Table and the shell's Menu button only where the app's file (or that part of it) is
byte-identical to the one here, so nothing the app changed is overwritten. Not copied into apps.
