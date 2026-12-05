#!/usr/bin/env node
// Launcher for the bundled share server. Kept as plain .js so the published
// package runs on any supported Node without type-stripping.
import { start } from '../dist/share.js'

start().catch(error => {
  console.error(error)
  process.exit(1)
})
