#!/bin/sh
# Compiles build/Ghost.icon (edit it with Xcode's Icon Composer) into build/mac-icon and
# build/icon.png. Needs Xcode 26 or newer. The results are committed, so that release
# builds on machines with an older Xcode get the same icon.
set -eu
cd "$(dirname "$0")/.."
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -R build/Ghost.icon "$work/Icon.icon"
mkdir "$work/out"
xcrun actool "$work/Icon.icon" --compile "$work/out" --app-icon Icon --include-all-app-icons \
  --platform macosx --target-device mac --minimum-deployment-target 26.0 --development-region en \
  --enable-on-demand-resources NO --output-partial-info-plist "$work/out/info.plist" --errors --warnings
mkdir -p build/mac-icon
cp "$work/out/Assets.car" "$work/out/Icon.icns" build/mac-icon/
"$(xcode-select -p)/../Applications/Icon Composer.app/Contents/Executables/ictool" build/Ghost.icon --export-image \
  --output-file build/icon.png --platform macOS --rendition Default --width 1024 --height 1024 --scale 1 >/dev/null
echo "Wrote build/mac-icon/Assets.car, build/mac-icon/Icon.icns and build/icon.png."
