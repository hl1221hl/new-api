/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { formatRatioCompact } from '@/lib/format'

/** Maximum allowed channel billing ratio (matches backend contract). */
export const MAX_CHANNEL_BILLING_RATIO = 10000

export type BillingRatioParseResult =
  | { valid: true; value: number | undefined }
  | { valid: false }

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function isValidBillingRatioNumber(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_CHANNEL_BILLING_RATIO
  )
}

/**
 * Read `billing_ratio` from a channel's `settings` JSON string.
 * Returns `null` when unset or invalid (channel follows group ratio),
 * `0` when explicitly configured as free, or a positive finite number.
 */
export function parseChannelBillingRatio(
  settings: string | null | undefined
): number | null {
  if (!settings?.trim()) return null
  try {
    const parsed: unknown = JSON.parse(settings)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null
    }
    const ratio = (parsed as Record<string, unknown>).billing_ratio
    return isValidBillingRatioNumber(ratio) ? normalizeZero(ratio) : null
  } catch {
    return null
  }
}

/**
 * Convert a persisted `billing_ratio` value into a controlled form string.
 * `undefined`/`null` -> `''`, `0` -> `'0'`, positive number -> string.
 */
export function billingRatioToFormString(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return ''
  }
  return String(normalizeZero(value))
}

/**
 * Parse and validate the controlled form string for `billing_ratio`.
 * Empty string clears the ratio; `0` is preserved explicitly.
 */
export function parseBillingRatioInput(
  value: string | undefined
): BillingRatioParseResult {
  const trimmed = (value ?? '').trim()
  if (trimmed === '') {
    return { valid: true, value: undefined }
  }
  const parsed = Number(trimmed)
  if (!isValidBillingRatioNumber(parsed)) {
    return { valid: false }
  }
  return { valid: true, value: normalizeZero(parsed) }
}

export function isOptionalBillingRatio(value: string | undefined): boolean {
  return parseBillingRatioInput(value).valid
}

/**
 * Apply the form's `billing_ratio` string onto a mutable settings object.
 * Empty input deletes `billing_ratio` so clearing never sends an empty JSON string.
 */
export function applyBillingRatioToSettings(
  settingsObj: Record<string, unknown>,
  input: string | undefined
): void {
  const parsed = parseBillingRatioInput(input)
  if (parsed.valid && parsed.value !== undefined) {
    settingsObj.billing_ratio = parsed.value
    return
  }
  delete settingsObj.billing_ratio
}

/**
 * Serialize updated `billing_ratio` back into a valid JSON object string (at least `{}`).
 */
export function serializeChannelBillingRatioSettings(
  existingSettings: string | null | undefined,
  input: string | undefined
): string {
  let settingsObj: Record<string, unknown> = {}
  if (existingSettings?.trim()) {
    try {
      const parsed: unknown = JSON.parse(existingSettings)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        settingsObj = parsed as Record<string, unknown>
      }
    } catch {
      settingsObj = {}
    }
  }
  applyBillingRatioToSettings(settingsObj, input)
  return JSON.stringify(settingsObj)
}

export function formatChannelBillingRatioValue(ratio: number): string {
  return `${formatRatioCompact(ratio)}x`
}
