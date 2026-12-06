import { existsSync, readFileSync } from 'node:fs'
import * as core from '@actions/core'

export function readEvent(): any {
  const { GITHUB_EVENT_PATH } = process.env
  if (GITHUB_EVENT_PATH && existsSync(GITHUB_EVENT_PATH)) {
    return JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'))
  }
  return {}
}

export function parseBooleanInput(name: string, defaultValue: boolean): boolean {
  const raw = core.getInput(name).trim().toLowerCase()
  if (!raw) return defaultValue
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error(`invalid boolean value for input "${name}": ${raw}`)
}

export function parseNumberInput(name: string): number | undefined {
  const raw = core.getInput(name).trim()
  if (!raw) return undefined
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`invalid positive integer for input "${name}": ${raw}`)
  }
  return value
}
