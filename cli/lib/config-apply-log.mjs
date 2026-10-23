import {appendFileSync, mkdirSync, writeFileSync, writeSync} from 'node:fs'
import {join} from 'node:path'

export function beginConfigApplyLog(configDir) {
  const directory = join(configDir, 'config-apply')
  mkdirSync(directory, {recursive: true, mode: 0o700})
  const id = `${new Date().toISOString().replaceAll(':', '-')}-${process.pid}`
  const file = join(directory, `${id}.log`)
  writeFileSync(file, '', {mode: 0o600, flag: 'wx'})
  for (const stream of [process.stdout, process.stderr]) {
    const original = stream.write
    stream.write = function (chunk, ...args) {
      appendFileSync(file, chunk)
      return original.call(this, chunk, ...args)
    }
  }
  process.on('exit', code => {
    const end = `\nconfig apply exit=${code}\nApply log: ${file}\n`
    appendFileSync(file, end)
    writeSync(2, `Apply log: ${file}\n`)
  })
  console.log(`Apply log: ${file}`)
  return {directory, id, file}
}
