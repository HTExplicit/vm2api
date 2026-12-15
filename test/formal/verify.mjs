import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

const directory = import.meta.dirname
const expected = JSON.parse(readFileSync(path.join(directory, 'expected-results.json'), 'utf8'))
const files = readdirSync(directory)
  .filter((name) => name.endsWith('.smt2'))
  .sort()
const registered = Object.keys(expected).sort()
if (!files.length || files.length !== registered.length || files.some((file, i) => file !== registered[i])) {
  throw new Error('Every .smt2 model must have expected results in expected-results.json')
}

const solver = process.env.Z3_BIN || 'z3'
let proofs = 0
let witnesses = 0
for (const file of files) {
  const run = spawnSync(solver, ['-smt2', path.join(directory, file)], { encoding: 'utf8' })
  if (run.error)
    throw new Error(`Cannot run ${solver} for ${file}: ${run.error.message}. Set Z3_BIN to the Z3 executable.`)
  if (run.status !== 0 || /^\(error\b/m.test(run.stdout)) {
    throw new Error(`${file}: Z3 exited with ${run.status}\n${run.stderr}\n${run.stdout}`)
  }
  const actual = run.stdout.split(/\r?\n/).filter((line) => /^(sat|unsat|unknown)$/.test(line))
  const answers = expected[file]
  if (!answers.length || actual.length !== answers.length) {
    throw new Error(`${file}: expected ${answers.length} solver answers, received ${actual.length}`)
  }
  for (const [i, answer] of actual.entries()) {
    if (answer === 'unknown' || answer !== answers[i]) {
      throw new Error(`${file} check ${i + 1}: expected ${answers[i]}, received ${answer}`)
    }
    if (answer === 'unsat') proofs++
    else witnesses++
  }
}
console.log(`${files.length} models: ${proofs} UNSAT, ${witnesses} SAT`)
