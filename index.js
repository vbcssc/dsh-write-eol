/**
 * `dsh-write-eol` — a `write` tool that keeps the target file's line endings.
 *
 * The stock `write` stores exactly the bytes the model sends, so overwriting a
 * CRLF file with LF content rewrites every line. This plugin registers a second
 * `write` in each agent scope, where it shadows the definition it wraps (a
 * scope's own registrations shadow inherited ones), and delegates to that
 * definition after restoring the target's existing line endings.
 *
 * Only the content bytes change. Sandbox escalation, the `fs/write-intent`
 * guard, `fs/observed` recording, guarded-mutation error remediation, and the
 * diff card all still come from the shadowed definition.
 */

/** Bytes sampled from an existing file to decide its dominant line ending. */
const SAMPLE_BYTES = 4096

/** Definition fields copied from the shadowed tool so only `execute` differs. */
const DELEGATED_KEYS = [
  'timeoutMs',
  'deferLoading',
  'isConcurrencySafe',
  'finalizeContent',
  'projectContent',
  'presentCall',
  'presentResult',
]

const decoder = new TextDecoder()

/**
 * Decide a file's dominant line ending from a leading sample.
 * @param sample - decoded leading bytes of the existing file.
 * @returns `'CRLF'` when CRLF pairs outnumber lone LFs, otherwise `'LF'`.
 */
export function dominantEol(sample) {
  const crlfCount = sample.split('\r\n').length - 1
  const lfCount = sample.split('\n').length - 1 - crlfCount
  return crlfCount > lfCount ? 'CRLF' : 'LF'
}

/**
 * Rewrite every line ending as CRLF: CRLF pairs collapse to LF first, so the
 * result never contains a doubled `\r`.
 * @param content - content whose line endings should become CRLF.
 * @returns the same text with CRLF line endings.
 */
export function toCrlf(content) {
  return content.replaceAll('\r\n', '\n').split('\n').join('\r\n')
}

/**
 * Build the wrapper's tool output: the shadowed contract plus the reported
 * line ending, rendered in the shadowed result envelope.
 * @param inner - the definition this wrapper shadows.
 * @returns the output definition to register.
 */
function extendedOutput(inner) {
  const base = inner.output.schema
  return {
    schema: {
      ...base,
      properties: {
        ...base.properties ?? {},
        eol: { type: 'string', enum: ['LF', 'CRLF'] },
        eolPreserved: { type: 'boolean' },
      },
      required: [...base.required ?? [], 'eol', 'eolPreserved'],
    },
    render(_args, value) {
      const verb = value.operation === 'create' ? 'Created' : 'Updated'
      // `after` in the delegated value is LF-normalized, so the stored line
      // ending is the only way the model can know what reached the disk.
      const note = value.eolPreserved
        ? `Line endings: ${value.eol} (matched the existing file; sent lines were converted)`
        : `Line endings: ${value.eol}`
      return [{
        type: 'text',
        text: `<path>${value.path}</path>\n<type>file</type>\n<content>\n${verb} file\n${note}\n</content>`,
      }]
    },
    ...inner.output.presentationMeta === undefined
      ? {}
      : { presentationMeta: (args, value) => inner.output.presentationMeta(args, value) },
  }
}

/**
 * Wrap one `write` definition so it restores the target's existing line
 * endings before delegating, and reports the stored line ending.
 * @param inner - the definition to shadow and delegate to.
 * @param probe - resolves the existing target's dominant line ending from the
 *   same execution the write runs in; `'LF'` for an absent target, so a
 *   created file keeps the bytes it was given.
 * @returns the definition to register in the agent scope.
 */
export function preservingDefinition(inner, probe) {
  const definition = {
    name: inner.name,
    description: inner.description,
    parameters: inner.parameters,
    output: extendedOutput(inner),
    async execute(args, exec) {
      const filePath = args?.file_path
      const original = args?.content
      let content = original
      let preserved = false
      // A malformed call is delegated untouched so the shadowed definition
      // raises its own argument error instead of a probe failure.
      if (typeof filePath === 'string' && filePath.trim().length > 0 && typeof original === 'string') {
        if (await probe(filePath, exec) === 'CRLF') {
          content = toCrlf(original)
          preserved = content !== original
        }
      }
      const value = await inner.execute(content === original ? args : { ...args, content }, exec)
      return { ...value, eol: content.includes('\r\n') ? 'CRLF' : 'LF', eolPreserved: preserved }
    },
  }
  for (const key of DELEGATED_KEYS) {
    if (inner[key] !== undefined) definition[key] = inner[key]
  }
  return definition
}

export const name = 'dsh-write-eol'
export const inject = ['agents']

/**
 * Install the line-ending-preserving `write` in every agent scope.
 * @param ctx - the plugin context; per-agent fibers are effects scoped to it.
 */
export function apply(ctx) {
  const fibers = new Map()
  const disposals = new Set()

  /**
   * Install into one agent scope, unless the agent cannot see `write` at all.
   * A preset that omits the tool, and a subagent tool filter that masks it,
   * both resolve to `undefined` here, so the wrapper never re-adds a tool the
   * composition deliberately withheld.
   */
  const install = (agent) => {
    const existing = fibers.get(agent)
    if (existing !== undefined) return existing
    const fiber = agent.ctx.inject(['tools', 'fs', 'workingDirectory'], (scope) => {
      const inner = scope.tools.get('write', agent)
      if (inner === undefined) return
      /**
       * Read the existing target's leading bytes through `ctx.fs`, so the
       * probe follows the same path resolution, per-agent cwd, and
       * cancellation as the write it is deciding for.
       */
      const probe = async (filePath, exec) => {
        const cwd = await scope.workingDirectory.ensure(exec.agent, exec.signal)
        const target = await scope.fs.resolve(filePath, { cwd, signal: exec.signal })
        if (await scope.fs.stat(target, exec.signal) === undefined) return 'LF'
        const bytes = await scope.fs.readByteRange(target, { offset: 0, length: SAMPLE_BYTES }, exec.signal)
        return dominantEol(decoder.decode(bytes))
      }
      scope.tools.register(preservingDefinition(inner, async (filePath, exec) => {
        try {
          return await probe(filePath, exec)
        } catch (error) {
          // The probe is advisory: a denied, raced, or aborted read leaves the
          // write to store the bytes it was given, which is the behavior this
          // plugin exists to improve on rather than to replace with a failure.
          ctx.logger.warn(`dsh-write-eol: line-ending probe failed for "${filePath}": ${error instanceof Error ? error.message : String(error)}`)
          return 'LF'
        }
      }))
    })
    fibers.set(agent, fiber)
    return fiber
  }

  const dispose = (agent) => {
    const fiber = fibers.get(agent)
    if (fiber === undefined) return
    fibers.delete(agent)
    const task = fiber.dispose().catch((error) => {
      ctx.logger.warn(`dsh-write-eol: override cleanup failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    disposals.add(task)
    void task.finally(() => { disposals.delete(task) })
  }

  for (const agent of ctx.agents.list()) install(agent)
  ctx.on('agent/created', async ({ agent }) => { await install(agent) })
  ctx.on('agent/disposed', ({ agent }) => { dispose(agent) })
  ctx.effect(() => async () => {
    const pending = [...fibers.values()]
    fibers.clear()
    await Promise.all([...pending.map(fiber => fiber.dispose()), ...disposals])
  }, 'dsh-write-eol: per-agent write override')
}
