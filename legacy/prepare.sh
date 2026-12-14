#!/usr/bin/env bash
# Rebuild the last production client with only the opt-in migration overlay.
set -euo pipefail
base=2b49ecace0bb75ec23f6f11c058c9068e0d4e18c
dest=${1:?provide an empty build directory}
mkdir -p "$dest"
test -z "$(ls -A "$dest")"
git archive "$base" | tar -x -C "$dest"
src="$dest/android/app/src/main/java/com/niocast"
cp legacy/Migration.kt "$src/ui/"
cp legacy/migration.js "$dest/web/public/"
python3 - "$dest" <<'PY'
import sys
from pathlib import Path
root = Path(sys.argv[1])
src = root / 'android/app/src/main/java/com/niocast'
def insert(path, marker, text):
    original = path.read_text()
    assert original.count(marker) == 1, marker
    path.write_text(original.replace(marker, text + marker))
insert(src / 'ui/MainActivity.kt', '                val scannedCode =', """                if (android.net.Uri.parse(scannedServer).host == "go.castman.org") {
                    statusTip = "请使用新版 castman 扫描新站二维码"
                    return@launch
                }
""")
insert(src / 'ui/MainActivity.kt', '                CastCockpitApp(lifecycleOwner', '                MigrationPrompt()\n')
insert(src / 'update/AppUpdateManager.kt', '    private fun computeFileSha256', Path('legacy/download.kt.inc').read_text())
insert(root / 'web/index.html', '</body>', '  <script src="/migration.js" defer></script>\n')
insert(root / 'android/app/src/main/AndroidManifest.xml', '    <application', '    <queries><package android:name="org.castman" /></queries>\n')
PY
