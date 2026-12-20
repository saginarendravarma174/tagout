import { spawn, type ChildProcess } from 'node:child_process'
import { CLI } from '../helpers.ts'


// Run the real command-line tool as its own program. Resolves as soon as its
// output contains `waitFor` (for `start`, which keeps running), or when it
// exits successfully.
export function runCli(dir: string, args: string[], stdin: string, waitFor?: string): Promise<{ child: ChildProcess; out: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args, '--dir', dir, '--passphrase-stdin'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    child.stdout.on('data', (c) => {
      out += c
      if (waitFor && out.includes(waitFor)) resolve({ child, out })
    })
    child.stderr.on('data', (c) => (err += c))
    child.on('close', (code) => (code === 0 ? resolve({ child, out }) : reject(new Error(`exited with ${code}: ${err.trim()}`))))
    child.stdin.end(stdin)
  })
}
