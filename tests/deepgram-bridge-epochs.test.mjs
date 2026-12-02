import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:net'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { WebSocket } from 'ws'

// A stand-in recognizer driven by the first byte of each audio frame:
//   1 → an interim result, 2 → an ordinary is_final,
//   3 → arm: the next Finalize is answered with a from_finalize result.
// A Finalize that is not armed gets no answer, as Deepgram often does.
// MOCK_CONNECT_SCRIPT (env) lets tests script sequential connect outcomes:
// comma-separated entries of 'ok', '402', or 'reset' (repeats the last entry).
const MOCK_SDK = `import { EventEmitter } from 'node:events';
  const script = (process.env.MOCK_CONNECT_SCRIPT || 'ok').split(',');
  let attempts = 0;
  export class DeepgramClient {
    listen = { v1: { connect: async () => {
      const idx = Math.min(attempts++, script.length - 1);
      const step = script[idx];
      console.log('[mock-sdk] connect attempt #' + attempts + ' -> ' + step);
      if (step === '402') {
        await new Promise(r => setTimeout(r, 10));
        throw new Error('Unexpected server response: 402');
      }
      if (step === 'reset') {
        await new Promise(r => setTimeout(r, 10));
        throw new Error('connect ECONNRESET');
      }
      const c = new EventEmitter();
      let armed = false;
      const result = (transcript, extra) => setTimeout(() => c.emit('message', {
        type: 'Results', start: .1, duration: .2, ...extra,
        channel: { alternatives: [{ transcript, words: [] }] },
      }), 5);
      c.socket = { readyState: 1, send(data) {
        if (typeof data === 'string') {
          if (JSON.parse(data).type === 'Finalize' && armed) {
            armed = false;
            result('Finalized words.', { is_final: true, speech_final: true, from_finalize: true });
          }
          return;
        }
        if (data[0] === 1) result('held words', { is_final: false });
        if (data[0] === 2) result('Fresh words.', { is_final: true, speech_final: true, from_finalize: false });
        if (data[0] === 3) armed = true;
        if (data[0] === 4) { c.socket.readyState = 3; c.emit('close', {}); }
      } };
      c.connect = () => setTimeout(() => c.emit('open'), 5);
      c.waitForOpen = async () => {};
      c.close = () => { c.socket.readyState = 3; c.emit('close', {}); };
      return c;
    } } };
  }`

function frame(tag, loud = false) {
  const buf = Buffer.alloc(3200, loud ? 0x40 : 0)
  buf[0] = tag
  return buf
}

async function withBridge(run, { connectScript = 'ok' } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-epochs-'))
  const portServer = createServer()
  portServer.listen(0, '127.0.0.1'); await once(portServer, 'listening')
  const port = portServer.address().port
  await new Promise(resolve => portServer.close(resolve))
  const hook = join(dir, 'mock-sdk.mjs')
  await writeFile(hook, `import { registerHooks } from 'node:module';
    registerHooks({resolve(s,c,next){return s==='@deepgram/sdk'
      ? {url:${JSON.stringify('data:text/javascript,' + encodeURIComponent(MOCK_SDK))},shortCircuit:true} : next(s,c)}});`)
  // HOME points at the temp dir so the bridge serves plain ws, not the machine's TLS.
  const child = spawn(process.execPath, ['--import', hook, 'bin/deepgram-runtime/deepgram-sdk-bridge.mjs', '--host', '127.0.0.1', '--port', String(port), '--key', 'synthetic-test-key'],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, HOME: dir, MOCK_CONNECT_SCRIPT: connectScript } })
  const exited = once(child, 'exit')
  const output = { log: '' }
  child.stdout.on('data', b => { output.log += b })
  child.stderr.on('data', b => { output.log += b })
  let ws
  try {
    for (let i = 0; !output.log.includes('WebSocket server on') && i < 250; i++) await new Promise(r => setTimeout(r, 20))
    assert.match(output.log, /WebSocket server on/)
    // The bridge prints its banner as it calls listen(), a moment before the port is bound.
    for (let i = 0; ; i++) {
      ws = new WebSocket(`ws://127.0.0.1:${port}`)
      const opened = await new Promise(resolve => { ws.once('open', () => resolve(true)); ws.once('error', () => resolve(false)) })
      if (opened) break
      assert.ok(i < 50, `bridge never accepted a connection\n${output.log}`)
      await new Promise(r => setTimeout(r, 20))
    }
    const messages = []
    ws.on('message', data => messages.push(JSON.parse(data)))
    const waitFor = async (predicate, tries = 150) => {
      for (let i = 0; !messages.some(predicate) && i < tries; i++) await new Promise(r => setTimeout(r, 10))
      assert.ok(messages.some(predicate), `${JSON.stringify(messages)}\n${output.log}`)
      return messages.find(predicate)
    }
    await run({ ws, messages, waitFor, output })
  } finally {
    ws?.close()
    child.kill('SIGTERM'); await exited
    await rm(dir, { recursive: true, force: true })
  }
}

test('a from_finalize result after an epoch advance is stamped with the current epoch, not the retired one', async () => {
  await withBridge(async ({ ws, messages, waitFor }) => {
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    // Nothing outstanding, so nothing is carried across this advance.
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 2 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 2)

    // Later speech on epoch 2 ends in a Finalize that Deepgram answers with from_finalize.
    ws.send(frame(3))
    ws.send(JSON.stringify({ type: 'finalize' }))
    const transcript = await waitFor(m => m.type === 'transcript')
    assert.equal(transcript.text, 'Finalized words.')
    assert.equal(transcript.epoch, 2)
    assert.equal(messages.filter(m => m.type === 'transcript').length, 1)
  })
})

test('an interim released by the backstop does not make later epoch advances carry a dead epoch', async () => {
  await withBridge(async ({ ws, messages, waitFor }) => {
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    ws.send(JSON.stringify({ type: 'start', carryBackstopMs: 50 }))

    // An interim is outstanding when he sends; the recognizer never finalizes it.
    ws.send(frame(1))
    await waitFor(m => m.type === 'transcript' && m.text === 'held words')
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 2 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 2)
    await new Promise(r => setTimeout(r, 150)) // the backstop releases the carry

    // Next send: nothing is outstanding now, so speech after it belongs to epoch 3.
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 3 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 3)
    ws.send(frame(2))
    const fresh = await waitFor(m => m.type === 'transcript' && m.text === 'Fresh words.')
    assert.equal(fresh.epoch, 3)
  })
})

// Skip, chat#11040210: never discard speech because of normal user actions. A tap in
// the composer advances the epoch with `edit: true`; the utterance the recognizer was
// finishing then belongs to the new epoch (the client writes it at the cursor). A
// send still carries it on the old epoch, so a message's tail stays with that message.
test('an edit advance stamps the in-flight utterance with the new epoch; a send advance still carries it', async () => {
  await withBridge(async ({ ws, waitFor }) => {
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    ws.send(frame(1))
    await waitFor(m => m.type === 'transcript' && m.text === 'held words' && m.epoch === 1)
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 2, edit: true }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 2)
    ws.send(frame(2))
    const edited = await waitFor(m => m.type === 'transcript' && m.text === 'Fresh words.')
    assert.equal(edited.epoch, 2)

    ws.send(frame(1))
    await waitFor(m => m.type === 'transcript' && m.text === 'held words' && m.epoch === 2)
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 3 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 3)
    ws.send(frame(2))
    const sent = await waitFor(m => m.type === 'transcript' && m.text === 'Fresh words.' && m !== edited)
    assert.equal(sent.epoch, 2, 'the tail of a sent message keeps its epoch')
  })
})

test('a start after a stop reconnects with epoch_ready for the current epoch', async () => {
  await withBridge(async ({ ws, messages, waitFor, output }) => {
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    ws.send(JSON.stringify({ type: 'stop' }))
    messages.length = 0
    ws.send(JSON.stringify({ type: 'start' }))
    await waitFor(m => m.type === 'status' && m.status === 'connected')
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    assert.doesNotMatch(output.log, /SUPPRESSED \(stale transition\)/)
  })
})

test('speech after an idle cutoff reconnects with epoch_ready and delivers the words that woke it', async () => {
  await withBridge(async ({ ws, messages, waitFor, output }) => {
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    ws.send(JSON.stringify({ type: 'start', idleMs: 200 }))
    await waitFor(m => m.type === 'status' && m.status === 'idle', 400)
    messages.length = 0

    ws.send(frame(2, true))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    const words = await waitFor(m => m.type === 'transcript' && m.text === 'Fresh words.')
    assert.equal(words.epoch, 1)
    assert.doesNotMatch(output.log, /SUPPRESSED \(stale transition\)/)
  })
})

test('speech_epoch after an idle cutoff clears idleClosed so quiet and loud frames flow to the new epoch and unexpected upstream closes are not swallowed', async () => {
  await withBridge(async ({ ws, messages, waitFor, output }) => {
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    ws.send(JSON.stringify({ type: 'start', idleMs: 200 }))
    await waitFor(m => m.type === 'status' && m.status === 'idle', 400)
    messages.length = 0

    // Advance epoch while idle (e.g. message send or target switch during idle pause):
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 2 }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 2)
    await waitFor(m => m.type === 'status' && m.status === 'connected' && m.epoch === 2)

    // Both a quiet frame (below resumeRms) and a loud frame must flow directly to the live epoch-2 recognizer
    // instead of getting trapped in idleClosed preroll or dropped when connectDeepgram sees dg already open:
    ws.send(frame(1, false))
    const interim = await waitFor(m => m.type === 'transcript' && m.text === 'held words')
    assert.equal(interim.epoch, 2)

    ws.send(frame(2, true))
    const finalWords = await waitFor(m => m.type === 'transcript' && m.text === 'Fresh words.')
    assert.equal(finalWords.epoch, 2)

    // An unexpected upstream close on the live connection must not be ignored as an idle close:
    ws.send(frame(4, false))
    for (let i = 0; !output.log.includes('not redialing — waits for audio/start (drop #1)') && i < 100; i++) {
      await new Promise(r => setTimeout(r, 10))
    }
    assert.match(output.log, /upstream closed.*not redialing — waits for audio\/start \(drop #1\)/)
  })
})

test('upstream 402 rejection does not loop on client same-epoch recovery start, and recovers on explicit start once cleared', async () => {
  await withBridge(async ({ ws, waitFor, output }) => {
    // Mirror src/voice.mjs:3340-3343 automatic same-epoch recovery on epoch_loss:
    ws.on('message', raw => {
      const m = JSON.parse(raw)
      if (m.type === 'epoch_loss') {
        ws.send(JSON.stringify({ type: 'start', epoch: m.epoch }))
      }
    })
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    ws.send(JSON.stringify({ type: 'start' }))

    await waitFor(m => m.type === 'epoch_error' && m.epoch === 1 && m.reason === 'connect-failed')
    await waitFor(m => m.type === 'status' && m.status === 'error' && m.epoch === 1)

    // Even if a client sends same-epoch recovery start directly, 402 must remain suppressed:
    ws.send(JSON.stringify({ type: 'start', epoch: 1 }))
    await new Promise(r => setTimeout(r, 200))

    const attempts = (output.log.match(/\[mock-sdk\] connect attempt #/g) || []).length
    assert.equal(attempts, 1, `expected exactly 1 upstream connect attempt on 402 without explicit user start, got ${attempts}:\n${output.log}`)
  }, { connectScript: '402' })

  // And when explicit user intent (`start` without epoch) arrives after a single 402 clears, it reconnects cleanly:
  await withBridge(async ({ ws, waitFor, output }) => {
    ws.on('message', raw => {
      const m = JSON.parse(raw)
      if (m.type === 'epoch_loss') {
        ws.send(JSON.stringify({ type: 'start', epoch: m.epoch }))
      }
    })
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    ws.send(JSON.stringify({ type: 'start' }))
    await waitFor(m => m.type === 'epoch_error' && m.epoch === 1)
    await new Promise(r => setTimeout(r, 120))
    assert.equal((output.log.match(/\[mock-sdk\] connect attempt #/g) || []).length, 1)

    // Explicit user start (no epoch) clears the 402 block and connects immediately:
    ws.send(JSON.stringify({ type: 'start' }))
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1)
    ws.send(frame(2, true))
    const transcript = await waitFor(m => m.type === 'transcript' && m.text === 'Fresh words.')
    assert.equal(transcript.epoch, 1)
  }, { connectScript: '402,ok' })
})

test('transient upstream connect failure backs off same-epoch recovery start instead of tight-looping, then recovers epoch_ready', async () => {
  await withBridge(async ({ ws, waitFor, output }) => {
    ws.on('message', raw => {
      const m = JSON.parse(raw)
      if (m.type === 'epoch_loss') {
        ws.send(JSON.stringify({ type: 'start', epoch: m.epoch }))
      }
    })
    ws.send(JSON.stringify({ type: 'speech_epoch', epoch: 1 }))
    ws.send(JSON.stringify({ type: 'start' }))

    await waitFor(m => m.type === 'epoch_loss' && m.epoch === 1)
    await new Promise(r => setTimeout(r, 200))
    const earlyAttempts = (output.log.match(/\[mock-sdk\] connect attempt #/g) || []).length
    assert.equal(earlyAttempts, 1, `same-epoch recovery must honor 1s backoff rather than redialing immediately, got ${earlyAttempts}`)

    // After the 1s initial backoff elapses, the scheduled same-epoch recovery connects and opens epoch 1:
    await waitFor(m => m.type === 'epoch_ready' && m.epoch === 1, 160)
    ws.send(frame(2, true))
    const transcript = await waitFor(m => m.type === 'transcript' && m.text === 'Fresh words.')
    assert.equal(transcript.epoch, 1)
  }, { connectScript: 'reset,ok' })
})
