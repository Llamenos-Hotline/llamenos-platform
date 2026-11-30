// Guard for #3217 (desktop half of #3168): every input and textarea that can
// hold user-entered content carries spellCheck=false, autoComplete=off and
// autoCorrect=off. Two layers, because each catches what the other cannot:
//   1. the shared primitives render the attributes and refuse an override;
//   2. a source scan finds any raw <input>/<textarea> outside them that does
//      not carry the attributes, so a new field cannot opt out by not using
//      the primitive.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'
import { describe, expect, it } from 'vitest'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Command, CommandInput } from '@/components/ui/command'
import { TEXT_INPUT_PRIVACY_PROPS } from '@/lib/text-input-privacy'

const CLIENT_ROOT = join(__dirname, '..')
const SPREAD_NAME = 'TEXT_INPUT_PRIVACY_PROPS'
const REQUIRED_ATTRS = ['spellCheck', 'autoComplete', 'autoCorrect']

/** Input types that carry no free-form text a keyboard service could read. */
const NON_TEXT_TYPES = new Set([
  'file', 'checkbox', 'radio', 'hidden', 'color', 'range', 'button', 'submit',
  'reset', 'image', 'date', 'datetime-local', 'time', 'month', 'week',
])

function tsxFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) return tsxFiles(full)
    return full.endsWith('.tsx') && !/\.(test|spec)\.tsx$/.test(full) ? [full] : []
  })
}

function staticType(el: ts.JsxOpeningLikeElement): string | null {
  for (const attr of el.attributes.properties) {
    if (ts.isJsxAttribute(attr) && attr.name.getText() === 'type') {
      const init = attr.initializer
      if (init && ts.isStringLiteral(init)) return init.text
      return null // dynamic type: cannot be proven non-text
    }
  }
  return 'text'
}

function offendersIn(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found: string[] = []
  const visit = (node: ts.Node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText()
      const isTextEntry = tag === 'input' || tag === 'textarea' || tag.endsWith('Primitive.Input')
      const type = tag === 'textarea' ? 'text' : staticType(node)
      if (isTextEntry && !(type !== null && NON_TEXT_TYPES.has(type))) {
        const props = node.attributes.properties
        const spreads = props.some(
          (p) => ts.isJsxSpreadAttribute(p) && p.expression.getText() === SPREAD_NAME,
        )
        const explicit = REQUIRED_ATTRS.every((name) =>
          props.some((p) => ts.isJsxAttribute(p) && p.name.getText() === name),
        )
        if (!spreads && !explicit) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart())
          found.push(`${relative(CLIENT_ROOT, file)}:${line + 1} <${tag}>`)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

const offenders = (file: string) => offendersIn(file, readFileSync(file, 'utf8'))

describe('text input privacy attributes (#3217)', () => {
  it('Input renders all three attributes and ignores a caller override', () => {
    const html = renderToStaticMarkup(
      <Input spellCheck autoComplete="on" autoCorrect="on" aria-label="x" />,
    )
    expect(html).toMatch(/spellcheck="false"/i)
    expect(html).toMatch(/autoComplete="off"/i)
    expect(html).toMatch(/autoCorrect="off"/i)
  })

  it('Textarea renders all three attributes and ignores a caller override', () => {
    const html = renderToStaticMarkup(
      <Textarea spellCheck autoComplete="on" autoCorrect="on" aria-label="x" />,
    )
    expect(html).toMatch(/spellcheck="false"/i)
    expect(html).toMatch(/autoComplete="off"/i)
    expect(html).toMatch(/autoCorrect="off"/i)
  })

  it('CommandInput renders all three attributes', () => {
    const html = renderToStaticMarkup(
      <Command>
        <CommandInput aria-label="x" />
      </Command>,
    )
    expect(html).toMatch(/spellcheck="false"/i)
    expect(html).toMatch(/autoComplete="off"/i)
    expect(html).toMatch(/autoCorrect="off"/i)
  })

  it('the shared props switch all three off', () => {
    expect(TEXT_INPUT_PRIVACY_PROPS).toEqual({
      spellCheck: false,
      autoComplete: 'off',
      autoCorrect: 'off',
    })
  })

  it('no raw text <input>/<textarea> in src/client lacks the attributes', () => {
    const all = tsxFiles(CLIENT_ROOT)
    expect(all.length).toBeGreaterThan(50) // the scan must actually see the tree
    // The primitives spread the props themselves; assert that separately above.
    const missing = all.flatMap(offenders)
    expect(missing).toEqual([])
  })

  it('the scan flags a raw field without the attributes and passes the compliant ones', () => {
    const scan = (jsx: string) => offendersIn(join(CLIENT_ROOT, 'fixture.tsx'), `export const X = () => ${jsx}`)
    expect(scan('<textarea className="a" />')).toHaveLength(1)
    expect(scan('<input type="text" autoComplete="off" />')).toHaveLength(1)
    expect(scan('<input type={kind} />')).toHaveLength(1)
    expect(scan('<input />')).toHaveLength(1)
    expect(scan('<textarea {...TEXT_INPUT_PRIVACY_PROPS} />')).toHaveLength(0)
    expect(scan('<input spellCheck={false} autoComplete="off" autoCorrect="off" />')).toHaveLength(0)
    expect(scan('<input type="file" />')).toHaveLength(0)
    expect(scan('<input type="checkbox" />')).toHaveLength(0)
  })
})
