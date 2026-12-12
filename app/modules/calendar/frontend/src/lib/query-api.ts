// SPDX-License-Identifier: AGPL-3.0-only
import type { CalendarEvent } from '../../../src/types'

export interface EventQueryParams {
  from: number
  to: number
  keyword?: string
}

export interface EventOccurrence {
  eventId: string
  occurrenceStartAt: number
  occurrenceEndAt: number
  event: CalendarEvent
}

export interface EventQueryResult {
  events: EventOccurrence[]
}
