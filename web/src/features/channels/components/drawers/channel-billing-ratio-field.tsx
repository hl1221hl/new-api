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
import type { Control } from 'react-hook-form'
import { useTranslation } from 'react-i18next'

import {
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form'
import { Input } from '@/components/ui/input'

import { MAX_CHANNEL_BILLING_RATIO } from '../../lib/channel-billing-ratio'
import type { ChannelFormValues } from '../../lib/channel-form'

type ChannelBillingRatioFieldProps = {
  control: Control<ChannelFormValues>
  disabled?: boolean
  sensitiveLocked?: boolean
}

/**
 * Controlled input for `settings.billing_ratio` inside the channel editor.
 * Preserves `'0'` as an explicit free multiplier and keeps `''` as unset.
 */
export function ChannelBillingRatioField(props: ChannelBillingRatioFieldProps) {
  const { t } = useTranslation()

  return (
    <FormField
      control={props.control}
      name='billing_ratio'
      render={({ field }) => (
        <FormItem>
          <FormLabel>{t('Channel Billing Ratio')}</FormLabel>
          <FormControl>
            <Input
              type='number'
              min={0}
              max={MAX_CHANNEL_BILLING_RATIO}
              step='any'
              inputMode='decimal'
              placeholder={t('Leave empty to follow group ratio')}
              disabled={props.disabled}
              name={field.name}
              ref={field.ref}
              onBlur={field.onBlur}
              value={field.value ?? ''}
              onChange={(event) => field.onChange(event.target.value)}
            />
          </FormControl>
          <FormDescription>
            {props.sensitiveLocked
              ? t('No permission to perform this action')
              : t(
                  'Optional channel-level multiplier (0–10000). Set to 0 for a free channel, or leave empty to follow the group ratio. Takes effect only when Channel Billing Ratio is enabled in Billing Settings.'
                )}
          </FormDescription>
          <FormMessage />
        </FormItem>
      )}
    />
  )
}
