#!/bin/sh
# The page tests, on a copy beside a link to node_modules: Pi Roam's build refuses the files of a Pi Roam installed inside
# the plugin's own folder.
set -e
from=$(cd "$(dirname "$0")/.." && pwd)
copy=$(mktemp -d)
trap 'rm -rf "$copy"' EXIT
mkdir "$copy/kiro"
(cd "$from" && tar -cf - --exclude ./node_modules --exclude ./.git .) | tar -xf - -C "$copy/kiro"
ln -s "$from/node_modules" "$copy/node_modules"
cd "$copy/kiro"
node --disable-warning=ExperimentalWarning --import @earendil-works/pi-roam/v1/testing/register \
	--test --test-timeout=120000 --test-force-exit "test/*.test.tsx"
