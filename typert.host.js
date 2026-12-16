// typert.host.js — build-time Typert contract for @aniu66y/dsh-tool-call-guard.
// The DSH typert loader reads the `./typert` export of a mounted package and
// registers its invocations at boot, so the Client half can call the read-only
// stats endpoint over the native Remote channel.
//
// This file must stay free of bare-package imports: the loader imports it
// directly with `import(pathToFileURL(file))`, outside the package's own
// dependency resolution.

const PACKAGE = '@aniu66y/dsh-tool-call-guard'
const SERVICE = 'toolCallGuard'

const ARGS_SYMBOL = PACKAGE + '/typert#EndpointArgs'
const RESULT_SYMBOL = PACKAGE + '/typert#JsonResult'

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === null || proto === Object.prototype
}

/** Results only reject cyclic references; dropped undefined fields match the official src-json path. */
function assertMarshalable(value, seen) {
  const marker = seen || new Set()
  if (value === null || typeof value !== 'object') return value
  if (marker.has(value)) throw new TypeError('cyclic RPC result')
  marker.add(value)
  try {
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1) assertMarshalable(value[index], marker)
      return value
    }
    for (const key of Reflect.ownKeys(value)) assertMarshalable(value[key], marker)
    return value
  } finally {
    marker.delete(value)
  }
}

/** Args codec: strict + non-empty typeSymbol + create() — the loader's hard requirements. */
export function argsCodec() {
  return {
    mode: 'strict',
    typeSymbol: ARGS_SYMBOL,
    create: () => ({
      parse(value) {
        if (!isPlainObject(value)) throw new TypeError(PACKAGE + ': endpoint args must be a plain object')
        return value
      },
    }),
  }
}

/** Result codec: encode is mandatory on strict result codecs. */
export function resultCodec() {
  return {
    mode: 'strict',
    typeSymbol: RESULT_SYMBOL,
    create: () => ({ parse: (value) => assertMarshalable(value) }),
    encode: (value) => assertMarshalable(value),
  }
}

/**
 * One direct Remote endpoint's InvocationDescriptor.
 * @param packageName - the package that owns this artifact.
 * @param endpoint - the endpoint (method) name.
 * @param {{mode?: 'stream', cancellation?: boolean}} [options] - stream marker and cancellation-aware signal parameter.
 * @returns the descriptor.
 */
export function buildInvocation(packageName, endpoint, options = {}) {
  const descriptor = {
    id: packageName + '#' + SERVICE + '/' + endpoint,
    service: SERVICE,
    namespace: SERVICE,
    method: endpoint,
    invocation: { kind: 'direct' },
    parameters: [{ name: 'args', wire: 'args', source: 'json', codec: argsCodec() }],
    result: resultCodec(),
    sourceLocation: { file: 'typert.host.js', line: 1, column: 1 },
  }
  if (options.mode === 'stream') descriptor.mode = 'stream'
  if (options.cancellation === true) descriptor.cancellation = { parameter: 'signal' }
  return descriptor
}

/**
 * The export the typert loader reads (`mod.TYPERT`). `schemas` stays empty on
 * purpose: both endpoints take one plain JSON object and expose only the
 * persisted count, so the codecs above are the whole contract. `stats` is a
 * unary read; `watch` is a stream Remote that pushes one snapshot per actual
 * interception (an opening snapshot first, no replay, no polling).
 */
export const TYPERT = {
  package: PACKAGE,
  face: 'host',
  schemas: [],
  invocations: [
    buildInvocation(PACKAGE, 'stats'),
    buildInvocation(PACKAGE, 'watch', { mode: 'stream', cancellation: true }),
  ],
  model: { services: [], events: [], objects: [] },
}

export default TYPERT
