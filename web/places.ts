import { mapSpace, mapTime, type PlaceRecord, stateOf } from '../core/places.ts'

export function placements(records: Iterable<PlaceRecord>, recordingId: string, time: number | undefined) {
  return [...records].flatMap(({ id, name, recordings }) => {
    const link = recordings.find((r) => r.recordingId === recordingId && !r.unlinkedAt)
    if (!link) return []
    return {
      id,
      name,
      poses: link.recorded.poses,
      state: stateOf(link, time),
      time: time === undefined ? null : mapTime(link, time),
      space: mapSpace(link, time),
    }
  })
}
type Placement = ReturnType<typeof placements>[number]

function alignment({ state, poses }: Placement) {
  if (state.space === 'aligned') return 'Aligned'
  if (state.space === 'partly_aligned') return 'Partly aligned'
  return poses ? 'Not aligned' : 'Pose unknown'
}

function clock({ state, time }: Placement) {
  if (time?.known) return `${time.at.slice(11, 19)} UTC`
  if (state.clock === 'known') return 'Time known'
  return state.clock === 'partly_known' ? 'Partly timed' : 'Time unknown'
}

function moment({ time }: Placement) {
  if (!time?.known) return null
  const spread = time.uncertaintySeconds === null ? 'uncertainty unknown' : `±${time.uncertaintySeconds}\u00a0s`
  return `${time.at.replace('T', ' ').replace('Z', ' UTC')}, ${spread}`
}

const element = (tag: string, text: string, className = '') => {
  const made = document.createElement(tag)
  made.textContent = text
  made.className = className
  return made
}

export function drawPlacements(line: HTMLElement, rows: HTMLElement, found: Placement[]) {
  line.hidden = rows.hidden = !found.length
  line.replaceChildren()
  rows.replaceChildren()
  line.title = ''
  if (!found.length) return
  const [first, ...others] = found
  const where = others.length ? `${first.name} +${others.length}` : first.name
  line.append(element('span', where, 'where'), element('span', `${alignment(first)} · ${clock(first)}`, 'what'))
  line.title = [first.name, alignment(first), moment(first) ?? clock(first)].join(' · ')
  for (const each of found) {
    const mapped = [each.space, each.time].flatMap((m) => (m?.known ? m.mapping : []))
    for (const [term, value] of [
      ['Place', each.name],
      ['Alignment', alignment(each)],
      ['Place time', moment(each) ?? clock(each)],
      ['Mappings', mapped.join(', ') || 'None'],
    ])
      rows.append(element('dt', term), element('dd', value))
  }
}
