#!/bin/sh
# Renders og.html into the PNG Open Graph images (1200x630) with headless Chrome. Run from this folder.
CHROME="${CHROME:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
shot() { "$CHROME" --headless=new --disable-gpu --hide-scrollbars --window-size=1200,630 --virtual-time-budget=4000 --screenshot="$PWD/$1.png" "file://$PWD/og.html?k=$2&t=$3" >/dev/null 2>&1; }
# the home page uses ../brand/og.png
# shot home "npm%20%C2%B7%20MIT%20%C2%B7%20for%20coding%20agents" "The%20web-app%20framework%20built%20for%20AI%20coding%20agents."
shot docs "Documentation" "Build business apps with generators, check and try."
shot use-cases "Use cases" "Booking, CRM, portals, inventory and internal tools, step by step."
shot compare "Comparisons" "crmrails next to Filament, Supabase, Django admin and Refine."
shot evidence "Evidence" "What was measured, and the caveats."
