// Runs before start.mjs. Written in old-style JavaScript on purpose: an old Node (for example the
// v12 that some Linux distributions ship) cannot even parse start.mjs, so its own version check
// never runs and the user only sees a SyntaxError. Keep this file free of modern syntax.
'use strict'
var parts = String(process.versions.node).split('.')
var major = Number(parts[0])
var minor = Number(parts[1])
if (!(major > 22 || (major === 22 && minor >= 19))) {
  process.stderr.write(
    'Node.js 22.19 or newer is required (found ' + process.version + ').\n' +
      'Download Node.js 22.19+ LTS from https://nodejs.org/ and restart your terminal.\n'
  )
  process.exit(1)
}
