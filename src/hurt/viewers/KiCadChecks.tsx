import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FileSource, HurtFile, KiCadIssue, KiCadReport } from '../types'
import { useLoad } from '../core/useLoad'
import { Gate } from '../ui/parts'

interface Page {
  type: 'pcb' | 'schematic'
  filename: string
  sheet_path: string
}

interface Project {
  active_page: Page | null
  pages(): Iterable<Page>
  set_active_page(page: Page): void
}

interface CheckViewer {
  show_markers(markers: { x: number; y: number; severity: string }[]): void
  focus_point(x: number, y: number, severity: string): void
}

export type KiCanvasEmbed = HTMLElement & { project?: Project }

const SEVERITIES = ['error', 'warning'] as const
const CHECKS = [
  { check: 'drc', title: 'Design rules (DRC)' },
  { check: 'erc', title: 'Electrical rules (ERC)' },
] as const

function activeViewer(embed: KiCanvasEmbed): CheckViewer | null {
  const page = embed.project?.active_page
  if (!page) return null
  const app = page.type === 'pcb' ? 'kc-board' : 'kc-schematic'
  const element = embed.shadowRoot
    ?.querySelector(`${app}-app`)
    ?.shadowRoot?.querySelector<HTMLElement & { loaded?: boolean; viewer?: CheckViewer }>(`${app}-viewer`)
  return element?.loaded && element.viewer ? element.viewer : null
}

interface Placer {
  onPage(page: Page | null | undefined, issue: KiCadIssue): boolean
  pageFor(issue: KiCadIssue): Page | undefined
}

// KiCad files some ERC results (undefined netclasses, for one) under the root sheet even when the item is
// on a subsheet, so an issue goes to the sheet whose file holds its first item's uuid.
function placer(embed: KiCanvasEmbed | null, report: KiCadReport, texts: Map<string, string>): Placer {
  const pages = [...(embed?.project?.pages() ?? [])]
  const sheets = new Map<KiCadIssue, string | undefined>()
  const sheetOf = (issue: KiCadIssue) => {
    if (sheets.has(issue)) return sheets.get(issue)
    const uuid = located(issue)?.uuid
    const holds = (page: Page) => !!uuid && page.type === 'schematic' && !!texts.get(page.filename)?.includes(uuid)
    const named = pages.find((page) => page.type === 'schematic' && page.sheet_path === issue.sheet)
    const sheet = !uuid || (named && holds(named)) ? issue.sheet : (pages.find(holds)?.sheet_path ?? issue.sheet)
    sheets.set(issue, sheet)
    return sheet
  }
  const onPage = (page: Page | null | undefined, issue: KiCadIssue) => {
    if (!page) return false
    return page.type === 'pcb'
      ? issue.check === 'drc' && report.board?.split('/').pop() === page.filename
      : issue.check === 'erc' && sheetOf(issue) === page.sheet_path
  }
  return { onPage, pageFor: (issue) => pages.find((page) => onPage(page, issue)) }
}

function located(issue: KiCadIssue) {
  return issue.items.find((item) => item.x !== undefined && item.y !== undefined)
}

function title(type: string) {
  const words = type.replaceAll('_', ' ')
  return words.charAt(0).toUpperCase() + words.slice(1)
}

function plural(n: number, word: string) {
  return `${n} ${word}${n === 1 ? '' : 's'}`
}

export default function KiCadChecks({
  source,
  file,
  sources,
  embed,
  hidden,
}: {
  source: FileSource
  file: HurtFile
  sources: { name: string; text: string }[]
  embed: KiCanvasEmbed | null
  hidden: boolean
}) {
  const state = useLoad(
    ({ signal, progress }) => {
      progress(null, 'Asking the server to check this design')
      return source.check!(file.path, { signal, onStatus: (message) => progress(null, message) })
    },
    [source.id, file.path],
  )
  const report = state.status === 'ready' ? state.value : null
  const pending = useRef<KiCadIssue | null>(null)
  const [loads, setLoads] = useState(0)
  const texts = useMemo(() => new Map(sources.map(({ name, text }) => [name, text])), [sources])
  const place = useMemo(() => report && placer(embed, report, texts), [embed, report, texts, loads])

  const paint = useCallback(() => {
    if (!embed || !report || !place) return
    const viewer = activeViewer(embed)
    if (!viewer) return
    const page = embed.project?.active_page
    const markers = report.issues.flatMap((issue) => {
      const at = issue.severity === 'exclusion' || !place.onPage(page, issue) ? null : located(issue)
      return at ? [{ x: at.x!, y: at.y!, severity: issue.severity }] : []
    })
    viewer.show_markers(markers)
    const target = pending.current
    const at = target && place.onPage(page, target) ? located(target) : null
    if (target && at) {
      pending.current = null
      viewer.focus_point(at.x!, at.y!, target.severity)
    }
  }, [embed, report, place])

  useEffect(() => {
    if (!embed) return
    const loaded = () => setLoads((n) => n + 1)
    embed.addEventListener('kicanvas:load', loaded)
    return () => embed.removeEventListener('kicanvas:load', loaded)
  }, [embed])

  useEffect(() => {
    paint()
    return () => {
      if (embed?.isConnected) activeViewer(embed)?.show_markers([])
    }
  }, [embed, paint])

  const focus = (issue: KiCadIssue) => {
    const page = place?.pageFor(issue)
    if (!embed || !page) return
    pending.current = issue
    if (embed.project?.active_page === page) paint()
    else embed.project?.set_active_page(page)
  }

  return (
    <aside className="hurt-checks" hidden={hidden} aria-label="KiCad checks">
      <Gate state={state}>
        {(value) => (
          <Results report={value} reachable={(issue) => !!located(issue) && !!place?.pageFor(issue)} onFocus={focus} />
        )}
      </Gate>
    </aside>
  )
}

function Results({
  report,
  reachable,
  onFocus,
}: {
  report: KiCadReport
  reachable: (issue: KiCadIssue) => boolean
  onFocus: (issue: KiCadIssue) => void
}) {
  const sections = useMemo(
    () =>
      CHECKS.filter(({ check }) => (check === 'drc' ? report.board : report.schematic)).map(({ check, title }) => {
        const issues = report.issues.filter((issue) => issue.check === check)
        return { check, title, issues, failed: report.failed[check] }
      }),
    [report],
  )

  return (
    <div className="hurt-checks__body">
      <p className="hurt-checks__note">
        Checked with KiCad {report.kicad ?? ''} using the design's own rules. Library checks are left out, because the
        server doesn't have KiCad's libraries.
      </p>
      {sections.map(({ check, title: heading, issues, failed }) => {
        const errors = issues.filter((issue) => issue.severity === 'error').length
        const warnings = issues.filter((issue) => issue.severity === 'warning').length
        const excluded = issues.filter((issue) => issue.severity === 'exclusion')
        return (
          <section key={check} className="hurt-checks__section">
            <h3 className="hurt-checks__heading">
              {heading}
              {!failed && (
                <span className={errors ? 'is-error' : warnings ? 'is-warning' : 'is-ok'}>
                  {errors || warnings ? `${plural(errors, 'error')} · ${plural(warnings, 'warning')}` : 'No problems'}
                </span>
              )}
            </h3>
            {failed && <p className="hurt-checks__failed">{failed}</p>}
            {SEVERITIES.map((severity) =>
              groups(issues.filter((issue) => issue.severity === severity)).map(([type, list]) => (
                <Group
                  key={`${severity}:${type}`}
                  label={title(type)}
                  severity={severity}
                  issues={list}
                  open={severity === 'error'}
                  reachable={reachable}
                  onFocus={onFocus}
                />
              )),
            )}
            {excluded.length > 0 && (
              <Group
                label="Excluded by the designer"
                severity="exclusion"
                issues={excluded}
                open={false}
                reachable={reachable}
                onFocus={onFocus}
              />
            )}
          </section>
        )
      })}
    </div>
  )
}

function groups(issues: KiCadIssue[]) {
  const byType = new Map<string, KiCadIssue[]>()
  for (const issue of issues) byType.set(issue.type, [...(byType.get(issue.type) ?? []), issue])
  return [...byType]
}

function Group({
  label,
  severity,
  issues,
  open,
  reachable,
  onFocus,
}: {
  label: string
  severity: KiCadIssue['severity']
  issues: KiCadIssue[]
  open: boolean
  reachable: (issue: KiCadIssue) => boolean
  onFocus: (issue: KiCadIssue) => void
}) {
  return (
    <details className={`hurt-checks__group is-${severity}`} open={open}>
      <summary>
        <span>{label}</span>
        <span className="hurt-checks__count">{issues.length}</span>
      </summary>
      <ul className="hurt-checks__list">
        {issues.map((issue, i) => {
          const content = (
            <>
              <span>{issue.description}</span>
              {issue.items.map((item, j) => (
                <small key={j}>{item.description}</small>
              ))}
              {issue.sheetName && issue.sheetName !== '/' && <small>Sheet {issue.sheetName}</small>}
              {issue.comment && <small>“{issue.comment}”</small>}
            </>
          )
          return (
            <li key={i}>
              {reachable(issue) ? (
                <button type="button" className="hurt-checks__issue" onClick={() => onFocus(issue)}>
                  {content}
                </button>
              ) : (
                <div className="hurt-checks__issue">{content}</div>
              )}
            </li>
          )
        })}
      </ul>
    </details>
  )
}
