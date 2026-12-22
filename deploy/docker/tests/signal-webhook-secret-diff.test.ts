/**
 * `.env.signal` carries the Signal webhook secret inside RECEIVE_WEBHOOK_URL, so
 * the task that writes it must not let `ansible-playbook --diff` print it (#3977).
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'

const ROLE = resolve(__dirname, '../../ansible/roles/llamenos-signal')

interface Task {
  name: string
  'ansible.builtin.template'?: { src: string }
  no_log?: boolean
}

describe('the Signal role', () => {
  it('writes a template that holds the webhook secret', () => {
    expect(readFileSync(resolve(ROLE, 'templates/env/signal.j2'), 'utf8')).toContain('RECEIVE_WEBHOOK_URL=')
  })

  it('writes it with no_log, so --diff prints nothing of it', () => {
    const tasks = parseYaml(readFileSync(resolve(ROLE, 'tasks/main.yml'), 'utf8')) as Task[]
    const writers = tasks.filter((task) => task['ansible.builtin.template']?.src === 'env/signal.j2')
    expect(writers.map((task) => task.no_log)).toEqual([true])
  })
})
