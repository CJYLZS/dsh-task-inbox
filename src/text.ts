/**
 * Text helpers shared by the protocol and the prompt builder.
 *
 * Kept in one module so the truncation marker is written once: a cut result and
 * a cut transcript must say the same thing about what was removed.
 *
 * @module dsh-task-inbox/text
 */

/**
 * Cut text to a character budget, appending a marker that names what was lost.
 *
 * The marker is part of the budget, not an addition to it: a result file's size
 * limit is the deployment's, and a marker that pushes past it defeats the limit
 * it reports on. When the budget cannot hold both, the text is cut further and
 * the marker still fits.
 *
 * @param text - complete text.
 * @param maxChars - configured budget in UTF-16 code units.
 * @param template - marker carrying `{removed}` where the omitted count belongs.
 * @returns the text unchanged when it fits, otherwise its head plus the marker.
 */
export function truncateText(text: string, maxChars: number, template: string): string {
  if (text.length <= maxChars) return text
  const removed = text.length - maxChars
  const marker = template.replace('{removed}', String(removed))
  const budget = maxChars - marker.length
  if (budget <= 0) return marker.slice(0, maxChars)
  return `${text.slice(0, budget)}${marker}`
}

/**
 * Join non-empty parts with a blank line between them.
 * @param parts - fragments in reading order.
 * @returns the joined text, with surrounding whitespace removed.
 */
export function joinParagraphs(parts: readonly string[]): string {
  return parts
    .map(part => part.trim())
    .filter(part => part !== '')
    .join('\n\n')
    .trim()
}
