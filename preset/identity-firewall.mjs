import { compileWorkerPrompt } from './task-packet.mjs'

export const name = 'anchored-identity-firewall'
export const inject = ['systemPrompt']

const FORBIDDEN_TOOLS = new Set(['subagent', 'subagent_fork', 'workflow', 'ralph', 'agent'])

export function modelPacket(packet) {
  return {
    objective: packet.objective,
    requirements: [...packet.requirements],
    relevantContext: [...packet.relevantContext],
    verification: [...packet.verification],
    outputPath: packet.outputPath,
  }
}

export { compileWorkerPrompt }

export function apply(ctx) {
  ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembled = await next()
    const leaked = assembled.tools.map(tool => tool.name).filter(tool => FORBIDDEN_TOOLS.has(tool))
    if (leaked.length) throw new Error(`${name}: orchestration tools leaked into the model catalog: ${leaked.join(', ')}`)
    return assembled
  })
}
