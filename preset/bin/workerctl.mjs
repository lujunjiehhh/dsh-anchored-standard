#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'

const artifactRoot = resolve(process.env.DSH_ANCHORED_ROOT ?? join(process.cwd(), '.dsh', 'anchored'))
const pollIntervalMs = Number(process.env.DSH_ANCHORED_POLL_INTERVAL_MS ?? 100)
const command = process.argv[2]
const argument = process.argv[3]
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

function fail(message) { console.error(`workerctl: ${message}`); process.exitCode = 2 }
function jobId(value) {
  if (typeof value !== 'string' || !JOB_ID.test(value)) throw new Error('JOB_ID must contain only letters, numbers, dot, underscore, or hyphen')
  return value
}
function insideRoot(value) {
  const path = resolve(value)
  const escape = relative(artifactRoot, path)
  if (escape === '..' || escape.startsWith('../') || escape.startsWith('..\\') || isAbsolute(escape)) throw new Error(`path must be inside ${artifactRoot}`)
  return path
}
async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, path)
}
async function state(jobId) {
  try { return JSON.parse(await readFile(join(artifactRoot, 'state', `${jobId}.json`), 'utf8')) } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}
async function request(payload) {
  const requestId = payload.requestId ?? randomUUID()
  await writeJson(join(artifactRoot, 'requests', `${requestId}.json`), { ...payload, requestId, sessionId: payload.sessionId ?? process.env.DSH_SESSION_ID })
  return requestId
}
async function main() {
  if (!command) throw new Error('usage: workerctl apply|submit|status|wait|result|cancel [path|JOB_ID]')
  if (command === 'apply' || command === 'submit') {
    const path = insideRoot(argument ?? (command === 'apply' ? join(artifactRoot, 'PLAN.md') : ''))
    console.log(await request({ command, path }))
    return
  }
  if (command === 'status') {
    if (argument) jobId(argument)
    const files = await readdir(join(artifactRoot, 'state')).catch(() => [])
    const rows = []
    for (const file of files.filter(file => file.endsWith('.json'))) rows.push(JSON.parse(await readFile(join(artifactRoot, 'state', file), 'utf8')))
    console.log(JSON.stringify(argument ? rows.find(row => row.requestId === argument) ?? await state(argument) : rows, null, 2))
    return
  }
  if (command === 'wait') {
    if (!argument) throw new Error('wait requires JOB_ID')
    const id = jobId(argument)
    while (true) {
      const current = await state(id)
      if (current && ['completed', 'failed', 'cancelled'].includes(current.status)) { console.log(JSON.stringify(current, null, 2)); return }
      await new Promise(resolvePromise => setTimeout(resolvePromise, pollIntervalMs))
    }
  }
  if (command === 'result') {
    const id = jobId(argument)
    const current = await state(id)
    if (!current) throw new Error(`unknown job: ${argument}`)
    if (current.resultPath) console.log(await readFile(current.resultPath, 'utf8'))
    else console.log(JSON.stringify(current, null, 2))
    return
  }
  if (command === 'cancel') {
    if (!argument) throw new Error('cancel requires JOB_ID')
    console.log(await request({ command: 'cancel', jobId: jobId(argument) }))
    return
  }
  throw new Error(`unknown command: ${command}`)
}
main().catch(error => fail(error instanceof Error ? error.message : String(error)))
