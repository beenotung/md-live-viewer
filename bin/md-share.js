#!/usr/bin/env node
// Launcher for the bundled share server. Kept as plain .js so the published
// package runs on any supported Node without type-stripping.
//
// The version check runs before `dist/share.js` is imported: the store needs
// `node:sqlite`, so an older Node must stop here with one readable line instead
// of failing inside the import (or after creating the data directory).
import {
  isSupportedNode,
  unsupportedNodeMessage,
} from '../dist/node-version.js'

let nodeVersion = process.versions.node
if (!isSupportedNode(nodeVersion)) {
  process.stderr.write(unsupportedNodeMessage(nodeVersion) + '\n')
  process.exit(1)
}

let { start } = await import('../dist/share.js')

start().catch(error => {
  console.error(error)
  process.exit(1)
})
