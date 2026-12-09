/** Shared formatting for the site's data pages. */

export const base = import.meta.env.BASE_URL.replace(/\/$/, '')

/** An internal URL under the site's base path. */
export const url = (path: string): string => `${base}/${path.replace(/^\//, '')}`

export function megabytes(bytes: number): string {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

export function kilobytes(bytes: number): string {
  return `${Math.round(bytes / 1024).toLocaleString('en-GB')} KB`
}

const long = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
const short = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })

export const longDate = (d: Date): string => long.format(d)
export const shortDate = (d: Date): string => short.format(d)
export const isoDate = (d: Date): string => d.toISOString().slice(0, 10)

/** "3 days ago", "2 months ago" — relative to the build, which is when the page was true. */
export function relative(d: Date, now = new Date()): string {
  const days = Math.round((now.getTime() - d.getTime()) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 30) return `${days} days ago`
  const months = Math.round(days / 30.4)
  if (months < 12) return `${months} month${months === 1 ? '' : 's'} ago`
  const years = Math.round(days / 365)
  return `${years} year${years === 1 ? '' : 's'} ago`
}
