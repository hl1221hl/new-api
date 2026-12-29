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
import { useTranslation } from 'react-i18next'

import { StatusBadge } from '@/components/status-badge'

import { isTagAggregateRow } from '../lib'
import {
  formatChannelBillingRatioValue,
  parseChannelBillingRatio,
} from '../lib/channel-billing-ratio'
import type { Channel } from '../types'

type ChannelBillingRatioCellProps = {
  channel: Channel
}

/**
 * Renders a channel's billing ratio across desktop table cells and mobile cards,
 * clearly distinguishing unset (follows group), explicit 0 (free), and custom ratios.
 */
export function ChannelBillingRatioCell(props: ChannelBillingRatioCellProps) {
  const { t } = useTranslation()

  if (isTagAggregateRow(props.channel)) {
    return <span className='text-muted-foreground text-xs'>-</span>
  }

  const ratio = parseChannelBillingRatio(props.channel.settings)
  if (ratio === null) {
    return (
      <span
        className='text-muted-foreground text-xs'
        title={t('Follows group ratio')}
      >
        {t('Follow Group')}
      </span>
    )
  }

  if (ratio === 0) {
    return (
      <StatusBadge
        label={t('Free (0x)')}
        variant='success'
        type='badge'
        size='sm'
        showDot={false}
      />
    )
  }

  return (
    <StatusBadge
      label={formatChannelBillingRatioValue(ratio)}
      variant='info'
      type='badge'
      size='sm'
      showDot={false}
      className='tabular-nums'
    />
  )
}
