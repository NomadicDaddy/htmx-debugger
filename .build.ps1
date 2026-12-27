$ErrorActionPreference = 'Stop'

$v = (Get-Content -Path './package.json' -Raw | ConvertFrom-Json)
"# building current version: $($v.version)"

'# install dependencies'
bun install --frozen-lockfile
if ($LASTEXITCODE -ne 0) { throw 'bun install --frozen-lockfile failed' }

'# build steps'
bun run lint
if ($LASTEXITCODE -ne 0) { throw 'bun run lint failed' }
bun run test
if ($LASTEXITCODE -ne 0) { throw 'bun run test failed' }
bun run css
if ($LASTEXITCODE -ne 0) { throw 'bun run css failed' }
bun run format
if ($LASTEXITCODE -ne 0) { throw 'bun run format failed' }

'# delete previous distribution files'
if (Test-Path -LiteralPath './dist') {
	Remove-Item -LiteralPath './dist' -Recurse -Force
}
New-Item -ItemType Directory -Path './dist' | Out-Null
New-Item -ItemType Directory -Path './releases' -Force | Out-Null

'# copy distribution files'
Copy-Item -Path '.\background.js' -Destination './dist/background.js' -Force -Verbose
Copy-Item -Path '.\background-log.js' -Destination './dist/background-log.js' -Force -Verbose
Copy-Item -Path '.\background-tabs.js' -Destination './dist/background-tabs.js' -Force -Verbose
Copy-Item -Path '.\capture-core.js' -Destination './dist/capture-core.js' -Force -Verbose
Copy-Item -Path '.\capture-serialize.js' -Destination './dist/capture-serialize.js' -Force -Verbose
Copy-Item -Path '.\content-relay.js' -Destination './dist/content-relay.js' -Force -Verbose
Copy-Item -Path '.\content-connection.js' -Destination './dist/content-connection.js' -Force -Verbose
Copy-Item -Path '.\content.js' -Destination './dist/content.js' -Force -Verbose
Copy-Item -Path '.\page-capture.js' -Destination './dist/page-capture.js' -Force -Verbose
Copy-Item -Path '.\devtools.html' -Destination './dist/devtools.html' -Force -Verbose
Copy-Item -Path '.\devtools.js' -Destination './dist/devtools.js' -Force -Verbose
Copy-Item -Path '.\htmx-debugger-logo-128.png' -Destination './dist/htmx-debugger-logo-128.png' -Force -Verbose
Copy-Item -Path '.\htmx-debugger-logo-16.png' -Destination './dist/htmx-debugger-logo-16.png' -Force -Verbose
Copy-Item -Path '.\htmx-debugger-logo-32.png' -Destination './dist/htmx-debugger-logo-32.png' -Force -Verbose
Copy-Item -Path '.\htmx-debugger-logo-48.png' -Destination './dist/htmx-debugger-logo-48.png' -Force -Verbose
Copy-Item -Path '.\output.css' -Destination './dist/output.css' -Force -Verbose
Copy-Item -Path '.\panel.html' -Destination './dist/panel.html' -Force -Verbose
Copy-Item -Path '.\panel-a11y.js' -Destination './dist/panel-a11y.js' -Force -Verbose
Copy-Item -Path '.\panel-render.js' -Destination './dist/panel-render.js' -Force -Verbose
Copy-Item -Path '.\panel-request.js' -Destination './dist/panel-request.js' -Force -Verbose
Copy-Item -Path '.\panel-history.js' -Destination './dist/panel-history.js' -Force -Verbose
Copy-Item -Path '.\panel-connection.js' -Destination './dist/panel-connection.js' -Force -Verbose
Copy-Item -Path '.\panel.js' -Destination './dist/panel.js' -Force -Verbose
Copy-Item -Path '.\readme.md' -Destination './dist/readme.md' -Force -Verbose
Copy-Item -Path '.\LICENSE' -Destination './dist/LICENSE' -Force -Verbose
Copy-Item -Path '.\THIRD_PARTY_LICENSES.md' -Destination './dist/THIRD_PARTY_LICENSES.md' -Force -Verbose
Copy-Item -Path '.\manifest.json' -Destination './dist/manifest.json' -Force -Verbose

'# build firefox dist'
Copy-Item -Path '.\manifest-firefox.json' -Destination './dist/manifest.json' -Force -Verbose

'# create versioned distribution archive'
$zipFileName = "htmx-debugger-firefox-$($v.version).zip"
$zipFilePath = "./dist/$zipFileName"

'# create zip of all files in ./dist/'
Compress-Archive -Path './dist/*' -DestinationPath $zipFilePath -Force
"  created zip file: $zipFilePath"

"# move $($zipFilePath) to ./releases"
Get-ChildItem -Path './dist/*.zip' | Move-Item -Destination './releases/' -Force

'# build chrome dist'
Copy-Item -Path '.\manifest.json' -Destination './dist/manifest.json' -Force -Verbose

'# create versioned distribution archive'
$zipFileName = "htmx-debugger-chrome-$($v.version).zip"
$zipFilePath = "./dist/$zipFileName"

'# create zip of all files in ./dist/'
Compress-Archive -Path './dist/*' -DestinationPath $zipFilePath -Force
"  created zip file: $zipFilePath"

"# move $($zipFilePath) to ./releases"
Get-ChildItem -Path './dist/*.zip' | Move-Item -Destination './releases/' -Force
