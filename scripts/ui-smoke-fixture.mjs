import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { chromium } from 'playwright-core'
import { createServer } from '../web/node_modules/vite/dist/node/index.js'

export const root = path.resolve(import.meta.dirname, '..')
const web = path.join(root, 'web')
export const executablePath =
  process.env.UI_BROWSER_EXE ||
  [
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/chromium',
    '/usr/bin/google-chrome',
  ].find((file) => fs.existsSync(file))
assert.ok(executablePath, 'set UI_BROWSER_EXE to an installed Chromium executable')

export function createUiServer({ plugins }) {
  return createServer({
    root: web,
    configFile: path.join(web, 'vite.config.ts'),
    server: { host: '127.0.0.1', port: 0 },
    plugins,
  })
}

export function launchUiBrowser(extraArgs = []) {
  return chromium.launch({ executablePath, headless: true, args: ['--no-proxy-server', ...extraArgs] })
}
