import * as monaco from 'monaco-editor'
import { TYPST_LANGUAGE_ID } from './typstLanguage'
import type { SpellReply, SpellRequest } from './spell.worker'

/** Monarch token types (see typstLanguage.ts) that represent checkable prose,
 *  as opposed to code, math, comments, raw blocks, references, etc. */
const PROSE_TOKEN_TYPES = new Set(['', 'bold.typst', 'italic.typst'])

const WORD_RE = /[A-Za-z][A-Za-z'’-]*/g

export interface SpellIssue {
  word: string
  lineNumber: number
  startColumn: number
  endColumn: number
}

// ── Worker client ──────────────────────────────────────────────────────────

let worker: Worker | null = null
let nextId = 1
const waiting = new Map<number, { resolve: (words: string[]) => void; reject: (e: Error) => void }>()

function ask(req: { type: 'check'; words: string[] } | { type: 'suggest'; word: string }): Promise<string[]> {
  if (!worker) {
    const w = worker = new Worker(new URL('./spell.worker.ts', import.meta.url), { type: 'module' })
    const fail = (message: string) => {
      for (const p of waiting.values()) p.reject(new Error(message))
      waiting.clear()
      // Start afresh next time (e.g. the dictionary could not be fetched while offline).
      w.terminate()
      if (worker === w) worker = null
    }
    w.onmessage = (e: MessageEvent<SpellReply>) => {
      if (e.data.error) { fail(e.data.error); return }
      waiting.get(e.data.id)?.resolve(e.data.words)
      waiting.delete(e.data.id)
    }
    w.onerror = e => fail(e.message)
  }
  const id = nextId++
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject })
    worker!.postMessage({ id, ...req } satisfies SpellRequest)
  })
}

/** Whether each word seen so far is spelled correctly, so a re-check only asks about new words. */
const verdicts = new Map<string, boolean>()
const suggestions = new Map<string, Promise<string[]>>()

function suggest(word: string): Promise<string[]> {
  let found = suggestions.get(word)
  if (!found) {
    found = ask({ type: 'suggest', word })
    found.catch(() => suggestions.delete(word))
    suggestions.set(word, found)
  }
  return found
}

function isCheckable(word: string): boolean {
  if (word.length < 2) return false
  if (/^[A-Z]+$/.test(word)) return false // acronyms (PDF, URL, ...)
  return true
}

interface Block { words: SpellIssue[]; lines: number; complete: boolean }
/** The blocks of text seen in the last pass, so only what was edited since is tokenized again. */
let blocks = new Map<string, Block>()

/** The document's prose words (skipping code, math, comments, raw blocks,
 *  labels/refs, numbers) and where they are. */
function proseWords(text: string): SpellIssue[] {
  const paragraphs = text.split('\n\n')
  const found: SpellIssue[] = []
  const seen: typeof blocks = new Map()
  let line = 0
  for (let i = 0; i < paragraphs.length;) {
    // A comment, formula or raw block can run over blank lines: take in more until it is closed.
    let size = 1
    let block: Block
    for (;; size *= 2) {
      const source = paragraphs.slice(i, i + size).join('\n\n')
      block = seen.get(source) ?? blocks.get(source) ?? scanBlock(source)
      seen.set(source, block)
      if (block.complete || i + size >= paragraphs.length) break
    }
    for (const w of block.words) found.push({ ...w, lineNumber: w.lineNumber + line })
    line += block.lines + 1
    i += size
  }
  blocks = seen
  return found
}

/** Words of one block, with line numbers from 1, and whether it leaves nothing open for the text after it. */
function scanBlock(text: string): Block {
  const found: SpellIssue[] = []
  const lines = text.split('\n')
  // A plain word added on a line of its own is only read as prose if nothing is still open.
  const tokensByLine = monaco.editor.tokenize(`${text}\nx`, TYPST_LANGUAGE_ID)
  const complete = tokensByLine[lines.length]?.[0]?.type === ''

  for (let i = 0; i < lines.length; i++) {
    const lineContent = lines[i]
    const tokens = tokensByLine[i] ?? []
    for (let t = 0; t < tokens.length; t++) {
      const token = tokens[t]
      if (!PROSE_TOKEN_TYPES.has(token.type)) continue
      let segStart = token.offset
      let segEnd = t + 1 < tokens.length ? tokens[t + 1].offset : lineContent.length
      if (token.type === 'bold.typst' || token.type === 'italic.typst') {
        // Strip the *…* or _..._ delimiters themselves.
        segStart += 1
        segEnd -= 1
      }
      if (segEnd <= segStart) continue

      const segment = lineContent.slice(segStart, segEnd)
      WORD_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = WORD_RE.exec(segment))) {
        const word = m[0]
        if (!isCheckable(word)) continue
        const startColumn = segStart + m.index + 1
        found.push({ word, lineNumber: i + 1, startColumn, endColumn: startColumn + word.length })
      }
    }
  }
  return { words: found, lines: lines.length, complete }
}

/** Words the dictionary doesn't recognize. The lookup itself happens in a worker. */
export async function findSpellIssues(text: string, extraDictionary: Set<string>): Promise<SpellIssue[]> {
  const words = proseWords(text)
  const unknown = new Set(words.map(w => w.word).filter(w => !verdicts.has(w)))
  if (unknown.size) {
    const wrong = new Set(await ask({ type: 'check', words: [...unknown] }))
    for (const w of unknown) verdicts.set(w, !wrong.has(w))
  }
  return words.filter(w => !verdicts.get(w.word) && !extraDictionary.has(w.word.toLowerCase()))
}

// ── Quick-fix integration ──────────────────────────────────────────────────
// A single CodeActionProvider is registered for the language (Monaco
// providers are global per language id, not per editor instance — this app
// only ever shows one editor at a time, so a module-level "current state"
// holder is sufficient and avoids re-registering on every render).

const ADD_TO_DICTIONARY_COMMAND = 'folio.spellcheck.addToDictionary'
const IGNORE_WORD_COMMAND = 'folio.spellcheck.ignoreWord'

interface SpellController {
  issues: SpellIssue[]
  onAddToDictionary: (word: string) => void
  onIgnoreWord: (word: string) => void
}

const controller: SpellController = {
  issues: [],
  onAddToDictionary: () => {},
  onIgnoreWord: () => {},
}

export function updateSpellController(patch: Partial<SpellController>): void {
  Object.assign(controller, patch)
}

let registered = false

/** Idempotent — safe to call on every Editor mount. */
export function registerSpellCodeActions(): void {
  if (registered) return
  registered = true

  // Corrections are looked up only when someone asks for them: on hover or in the Quick Fix menu.
  monaco.languages.registerHoverProvider(TYPST_LANGUAGE_ID, {
    async provideHover(_model, position) {
      const issue = controller.issues.find(i =>
        i.lineNumber === position.lineNumber && position.column >= i.startColumn && position.column <= i.endColumn)
      if (!issue) return null
      const found = (await suggest(issue.word).catch(() => [])).slice(0, 3)
      const text = found.length ? found.map(s => `**${s}**`).join(', ') : '_no suggestions_'
      return {
        range: new monaco.Range(issue.lineNumber, issue.startColumn, issue.lineNumber, issue.endColumn),
        contents: [{ value: `Possibly misspelled — ${text}\n\nRight-click for Quick Fix.` }],
      }
    },
  })

  monaco.languages.registerCodeActionProvider(TYPST_LANGUAGE_ID, {
    async provideCodeActions(model, range, _context, token) {
      const issue = controller.issues.find(i =>
        i.lineNumber === range.startLineNumber &&
        range.startColumn <= i.endColumn && range.endColumn >= i.startColumn
      )
      if (!issue) return { actions: [], dispose() {} }

      const wordRange = new monaco.Range(issue.lineNumber, issue.startColumn, issue.lineNumber, issue.endColumn)
      const found = (await suggest(issue.word).catch(() => [])).slice(0, 5)
      if (token.isCancellationRequested) return { actions: [], dispose() {} }

      const actions: monaco.languages.CodeAction[] = found.map(s => ({
        title: `Change to “${s}”`,
        kind: 'quickfix',
        isPreferred: true,
        edit: {
          edits: [{
            resource: model.uri,
            textEdit: { range: wordRange, text: s },
            versionId: undefined,
          }],
        },
      }))

      actions.push({
        title: `Add “${issue.word}” to dictionary`,
        kind: 'quickfix',
        command: { id: ADD_TO_DICTIONARY_COMMAND, title: 'Add to dictionary', arguments: [issue.word] },
      })
      actions.push({
        title: `Ignore “${issue.word}” for this session`,
        kind: 'quickfix',
        command: { id: IGNORE_WORD_COMMAND, title: 'Ignore word', arguments: [issue.word] },
      })

      return { actions, dispose() {} }
    },
  })

  monaco.editor.registerCommand(ADD_TO_DICTIONARY_COMMAND, (_accessor, word: string) => {
    controller.onAddToDictionary(word)
  })
  monaco.editor.registerCommand(IGNORE_WORD_COMMAND, (_accessor, word: string) => {
    controller.onIgnoreWord(word)
  })
}
