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
import type { LogOtherData } from '../types'

export type LogBillingRatioSource = 'channel' | 'user_group' | 'group'

export type ResolvedLogBillingRatio = {
  source: LogBillingRatioSource
  ratio: number
  originalGroupRatio?: number
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

/**
 * Resolve the effective billing ratio and its source from `logs.other`.
 * Recognizes admin-only `ratio_source === 'channel'` (preserving 0 and 1),
 * while preserving legacy `user_group_ratio` / `group_ratio` precedence when absent.
 */
export function resolveLogBillingRatio(
  other: LogOtherData | null | undefined
): ResolvedLogBillingRatio | null {
  if (!other) return null

  if (other.admin_info?.ratio_source === 'channel') {
    let channelRatio: number | null = null
    if (isFiniteNumber(other.admin_info.channel_billing_ratio)) {
      channelRatio = other.admin_info.channel_billing_ratio
    } else if (isFiniteNumber(other.group_ratio)) {
      channelRatio = other.group_ratio
    }
    if (channelRatio === null) return null
    const originalGroupRatio = isFiniteNumber(
      other.admin_info.original_group_ratio
    )
      ? other.admin_info.original_group_ratio
      : undefined
    return {
      source: 'channel',
      ratio: channelRatio === 0 ? 0 : channelRatio,
      ...(originalGroupRatio !== undefined ? { originalGroupRatio } : {}),
    }
  }

  if (isFiniteNumber(other.user_group_ratio) && other.user_group_ratio !== -1) {
    return {
      source: 'user_group',
      ratio: other.user_group_ratio === 0 ? 0 : other.user_group_ratio,
    }
  }

  if (isFiniteNumber(other.group_ratio)) {
    return {
      source: 'group',
      ratio: other.group_ratio === 0 ? 0 : other.group_ratio,
    }
  }

  return null
}

/**
 * Resolve the ratio shown inline in table rows and mobile cards.
 * Explicit channel ratios are always shown (including 1x and 0x);
 * regular group ratios continue hiding unit 1x to avoid visual noise.
 */
export function resolveInlineLogBillingRatio(
  other: LogOtherData | null | undefined,
  options?: { hideUnitUserGroup?: boolean }
): ResolvedLogBillingRatio | null {
  const resolved = resolveLogBillingRatio(other)
  if (!resolved) return null
  if (resolved.source === 'channel') return resolved
  if (resolved.source === 'user_group') {
    if (options?.hideUnitUserGroup && resolved.ratio === 1) return null
    return resolved
  }
  return resolved.ratio !== 1 ? resolved : null
}

export function getLogBillingRatioLabelKey(
  source: LogBillingRatioSource
): 'Channel Ratio' | 'User Exclusive Ratio' | 'Group Ratio' {
  if (source === 'channel') return 'Channel Ratio'
  if (source === 'user_group') return 'User Exclusive Ratio'
  return 'Group Ratio'
}
