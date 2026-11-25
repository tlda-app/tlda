import { appendToken } from '../authToken'
import { getFleetWsBase } from './fleet-data.mjs'
import { createFleetOperationTransport } from '../../shared/fleet-operation-transport.mjs'
import { rejectWsRequests, startWsRequest } from '../../shared/ws-request-policy.mjs'
import { TERMINAL_RECEIPT_TIMEOUT_MS } from '../../shared/terminal-input-policy.mjs'

type TerminalCapabilities = { terminalInputAllowed?: boolean; submitReceipts?: boolean; inputReceipts?: boolean }

export type TerminalTransportFrame =
  | { type: 'output'; data: string; encoding?: string }
  | { type: 'size'; cols: number; rows: number }
  | { type: 'capabilities'; terminalInputAllowed?: boolean; capabilities?: TerminalCapabilities }
  | { type: 'error'; message?: string }
  | { type: string; data?: string; encoding?: string; message?: string; cols?: number; rows?: number; terminalInputAllowed?: boolean; capabilities?: TerminalCapabilities }

export interface TerminalTransport {
  close(): void
  input(data: string): boolean
  inputWithReceipt(data: string): Promise<boolean>
  resize(cols: number, rows: number): boolean
  submit(text: string): Promise<boolean>
  isOpen(): boolean
}

interface TerminalTransportOptions {
  agentId: string
  onOpen?: () => void
  onFrame?: (frame: TerminalTransportFrame) => void
  onError?: () => void
  onClose?: (event: CloseEvent) => void
}

/**
 * The terminal channel is intentionally ephemeral: input and resize frames are
 * meaningful only to the currently attached PTY and must never replay after a
 * reconnect. This adapter is the sole owner of its WebSocket wire format.
 */
export function openTerminalTransport(options: TerminalTransportOptions): TerminalTransport {
  const socket = new WebSocket(appendToken(
    `${getFleetWsBase()}/ws/terminal?agent=${encodeURIComponent(options.agentId)}`,
  ))
  let capabilities: TerminalCapabilities = {}
  const pending = new Map<string, { resolve(value: boolean): void; reject(error: Error): void }>()
  const loseReceipts = () => {
    capabilities = {}
    rejectWsRequests(pending, () => new Error('Terminal input outcome unknown. The connection was lost before the daemon receipt arrived.'))
  }

  const send = (frame: object) => {
    if (socket.readyState !== WebSocket.OPEN) return false
    socket.send(JSON.stringify(frame))
    return true
  }

  socket.onopen = () => options.onOpen?.()
  socket.onmessage = (event) => {
    try {
      const frame = JSON.parse(event.data)
      if (frame.id && ('result' in frame || 'error' in frame)) {
        const request = pending.get(frame.id)
        if (!request) return
        if (frame.error) request.reject(new Error(frame.error.message || String(frame.error)))
        else if (frame.result?.ok === true) request.resolve(true)
        else request.reject(new Error('Terminal input outcome unknown. No positive daemon receipt was received.'))
        return
      }
      if (frame.type === 'capabilities') capabilities = frame.capabilities || {}
      options.onFrame?.(frame)
    } catch {
      // A malformed terminal frame cannot be applied to the current PTY.
    }
  }
  socket.onerror = () => {
    loseReceipts()
    options.onError?.()
  }
  socket.onclose = (event) => {
    loseReceipts()
    options.onClose?.(event)
  }

  const operationTransport = createFleetOperationTransport({
    name: 'browser-terminal',
    resolveDestination: () => options.agentId,
    sendEphemeral: (operation: string, frame: { receipt?: boolean }, transportOptions: any) => {
      const wire = {
        ...frame,
        operation_id: transportOptions.envelope.operation_id,
        fleet_operation: transportOptions.envelope,
      }
      if (operation === 'terminal-submit' || frame.receipt) {
        if (socket.readyState !== WebSocket.OPEN) throw new Error('Terminal connection unavailable. Input was not sent.')
        const supported = frame.receipt ? capabilities.inputReceipts : capabilities.submitReceipts
        if (supported !== true) throw new Error('Input was not sent. This terminal connection is not ready to confirm dispatch.')
        let reason = 'The terminal socket is no longer open.'
        return startWsRequest({
          pending, id: wire.operation_id, type: operation,
          idleTimeoutMs: undefined, deadlineMs: TERMINAL_RECEIPT_TIMEOUT_MS,
          makeDeadlineError: () => new Error(`Terminal input outcome unknown. No dispatch receipt arrived within ${TERMINAL_RECEIPT_TIMEOUT_MS / 1000} seconds. Check the terminal before sending again.`),
          makeSendError: () => new Error(`Terminal input was not sent. ${reason}`),
          send: () => {
            try {
              return send(wire)
            } catch (error) {
              reason = error instanceof Error ? error.message : String(error)
              return false
            }
          },
        })
      }
      const sent = send(wire)
      if (!sent && operation === 'terminal-input') {
        queueMicrotask(() => options.onFrame?.({
          type: 'error',
          message: 'Terminal connection unavailable; input was not sent.',
        }))
      }
      return sent
    },
  })

  return {
    close() {
      loseReceipts()
      socket.close()
    },
    input(data) {
      return operationTransport.ephemeral('terminal-input', { type: 'input', data })
    },
    async inputWithReceipt(data) {
      return operationTransport.ephemeral('terminal-input', { type: 'input', data, receipt: true })
    },
    resize(cols, rows) {
      return operationTransport.ephemeral('terminal-resize', { type: 'resize', cols, rows })
    },
    async submit(text) {
      return operationTransport.ephemeral('terminal-submit', { type: 'submit', text })
    },
    isOpen() {
      return socket.readyState === WebSocket.OPEN
    },
  }
}
