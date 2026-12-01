import { EVENT_DATE, EVENT_NAME } from './tickets'

export const SETTINGS_KEY = 'vertex-events-settings-v1'

export function loadEventSettings() {
  const stored = localStorage.getItem(SETTINGS_KEY)
  if (!stored) return { eventName: EVENT_NAME, eventDate: EVENT_DATE }
  const parsed = JSON.parse(stored)
  return { eventName: parsed.eventName || EVENT_NAME, eventDate: parsed.eventDate || EVENT_DATE }
}
