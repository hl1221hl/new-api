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
import { describe, expect, test } from 'vitest'

import { channelSchema } from '../../types'
import {
  billingRatioToFormString,
  parseChannelBillingRatio,
  serializeChannelBillingRatioSettings,
} from '../channel-billing-ratio'
import {
  CHANNEL_FORM_DEFAULT_VALUES,
  channelFormSchema,
  transformChannelToFormDefaults,
  transformFormDataToCreatePayload,
  transformFormDataToUpdatePayload,
  type ChannelFormValues,
} from '../channel-form'

function makeFormValues(
  overrides: Partial<ChannelFormValues> = {}
): ChannelFormValues {
  return {
    ...CHANNEL_FORM_DEFAULT_VALUES,
    name: 'OpenAI Primary',
    type: 1,
    key: 'sk-test-key',
    models: 'gpt-4o',
    group: ['default'],
    ...overrides,
  }
}

function makeChannel(settings: string) {
  return channelSchema.parse({
    id: 42,
    name: 'OpenAI Primary',
    type: 1,
    key: '',
    status: 1,
    created_time: 1,
    test_time: 0,
    response_time: 0,
    balance_updated_time: 0,
    models: 'gpt-4o',
    group: 'default',
    settings,
  })
}

describe('channel billing_ratio form parsing, validation and serialization', () => {
  test('maps undefined/null, 0, and positive billing_ratio into controlled form strings', () => {
    expect(billingRatioToFormString(undefined)).toBe('')
    expect(billingRatioToFormString(null)).toBe('')
    expect(billingRatioToFormString(0)).toBe('0')
    expect(billingRatioToFormString(0.35)).toBe('0.35')

    expect(
      transformChannelToFormDefaults(makeChannel('{}')).billing_ratio
    ).toBe('')
    expect(
      transformChannelToFormDefaults(
        makeChannel(JSON.stringify({ billing_ratio: 0 }))
      ).billing_ratio
    ).toBe('0')
    expect(
      transformChannelToFormDefaults(
        makeChannel(JSON.stringify({ billing_ratio: 0.35 }))
      ).billing_ratio
    ).toBe('0.35')
  })

  test.each(['', '0', '0.35', '1', '10000'])(
    'accepts valid billing_ratio input "%s"',
    (input) => {
      const result = channelFormSchema.safeParse(
        makeFormValues({ billing_ratio: input })
      )
      expect(result.success).toBe(true)
    }
  )

  test.each(['-0.01', '-1', '10000.01', 'abc', 'NaN', 'Infinity'])(
    'rejects invalid billing_ratio input "%s"',
    (input) => {
      const result = channelFormSchema.safeParse(
        makeFormValues({ billing_ratio: input })
      )
      expect(result.success).toBe(false)
    }
  )

  test('preserves explicit 0 and positive decimals when creating and updating a channel', () => {
    const zeroCreate = transformFormDataToCreatePayload(
      channelFormSchema.parse(makeFormValues({ billing_ratio: '0' }))
    )
    expect(JSON.parse(zeroCreate.channel.settings ?? '')).toMatchObject({
      billing_ratio: 0,
    })

    const decimalUpdate = transformFormDataToUpdatePayload(
      channelFormSchema.parse(makeFormValues({ billing_ratio: '0.35' })),
      42
    )
    expect(JSON.parse(decimalUpdate.settings ?? '')).toMatchObject({
      billing_ratio: 0.35,
    })
  })

  test('deletes billing_ratio and emits valid non-empty JSON when cleared', () => {
    expect(
      serializeChannelBillingRatioSettings(
        JSON.stringify({ billing_ratio: 0.5 }),
        ''
      )
    ).toBe('{}')

    const clearedUpdate = transformFormDataToUpdatePayload(
      channelFormSchema.parse(
        makeFormValues({
          billing_ratio: '',
          settings: JSON.stringify({
            billing_ratio: 0.5,
            custom_flag: true,
          }),
        })
      ),
      42
    )
    expect(clearedUpdate.settings).toBeTruthy()
    const parsed = JSON.parse(clearedUpdate.settings as string)
    expect(parsed).not.toHaveProperty('billing_ratio')
    expect(parsed.custom_flag).toBe(true)
  })

  test('parseChannelBillingRatio distinguishes unset, explicit 0, positive, and invalid values', () => {
    expect(parseChannelBillingRatio(undefined)).toBeNull()
    expect(parseChannelBillingRatio('')).toBeNull()
    expect(parseChannelBillingRatio('{}')).toBeNull()
    expect(parseChannelBillingRatio('{bad-json')).toBeNull()
    expect(
      parseChannelBillingRatio(JSON.stringify({ billing_ratio: -1 }))
    ).toBeNull()
    expect(
      parseChannelBillingRatio(JSON.stringify({ billing_ratio: 10001 }))
    ).toBeNull()
    expect(parseChannelBillingRatio(JSON.stringify({ billing_ratio: 0 }))).toBe(
      0
    )
    expect(
      parseChannelBillingRatio(JSON.stringify({ billing_ratio: 0.35 }))
    ).toBe(0.35)
  })
})
