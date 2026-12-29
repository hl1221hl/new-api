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
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { getCoreRowModel, useReactTable } from '@tanstack/react-table'
import { fireEvent, render, screen } from '@testing-library/react'
import { useForm, useWatch } from 'react-hook-form'
import { describe, expect, test, vi } from 'vitest'

import { Form } from '@/components/ui/form'
import { TooltipProvider } from '@/components/ui/tooltip'

import {
  CHANNEL_FORM_DEFAULT_VALUES,
  type ChannelFormValues,
} from '../../lib/channel-form'
import { channelSchema, type Channel } from '../../types'
import { ChannelBillingRatioCell } from '../channel-billing-ratio-cell'
import { ChannelCard } from '../channel-card'
import { useChannelsColumns } from '../channels-columns'
import { ChannelsProvider } from '../channels-provider'
import { ChannelBillingRatioField } from '../drawers/channel-billing-ratio-field'

vi.mock('@lobehub/icons', () => ({}))

function makeChannel(settings: string, id = 1): Channel {
  return channelSchema.parse({
    id,
    name: `Channel ${id}`,
    type: 1,
    key: '',
    status: 1,
    created_time: 1,
    test_time: 0,
    response_time: 120,
    balance_updated_time: 0,
    models: 'gpt-4o',
    group: 'default',
    settings,
  })
}

function ChannelCardFixture(props: { channel: Channel }) {
  const columns = useChannelsColumns()
  // eslint-disable-next-line react-hooks/incompatible-library
  const table = useReactTable({
    data: [props.channel],
    columns,
    getCoreRowModel: getCoreRowModel(),
  })
  return <ChannelCard row={table.getRowModel().rows[0]} isSelected={false} />
}

function FieldFixture(props: {
  defaultValue?: string
  disabled?: boolean
  sensitiveLocked?: boolean
}) {
  const form = useForm<ChannelFormValues>({
    defaultValues: {
      ...CHANNEL_FORM_DEFAULT_VALUES,
      billing_ratio: props.defaultValue ?? '',
    },
  })
  const billingRatio = useWatch({
    control: form.control,
    name: 'billing_ratio',
  })
  return (
    <Form {...form}>
      <ChannelBillingRatioField
        control={form.control}
        disabled={props.disabled}
        sensitiveLocked={props.sensitiveLocked}
      />
      <output data-testid='ratio-value'>{billingRatio}</output>
    </Form>
  )
}

describe('ChannelBillingRatioCell and ChannelCard', () => {
  test('distinguishes unset, explicit free 0, and positive billing ratio states', () => {
    const { rerender } = render(
      <ChannelBillingRatioCell channel={makeChannel('{}')} />
    )
    expect(screen.getByText('Follow Group')).toBeVisible()

    rerender(
      <ChannelBillingRatioCell
        channel={makeChannel(JSON.stringify({ billing_ratio: 0 }))}
      />
    )
    expect(screen.getByText('Free (0x)')).toBeVisible()

    rerender(
      <ChannelBillingRatioCell
        channel={makeChannel(JSON.stringify({ billing_ratio: 0.35 }))}
      />
    )
    expect(screen.getByText('0.35x')).toBeVisible()
  })

  test('displays the channel billing ratio on the mobile ChannelCard', () => {
    const queryClient = new QueryClient()
    const { rerender } = render(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <ChannelsProvider>
            <ChannelCardFixture
              channel={makeChannel(JSON.stringify({ billing_ratio: 0 }))}
            />
          </ChannelsProvider>
        </TooltipProvider>
      </QueryClientProvider>
    )
    expect(screen.getByText('Billing Ratio')).toBeVisible()
    expect(screen.getByText('Free (0x)')).toBeVisible()

    rerender(
      <QueryClientProvider client={queryClient}>
        <TooltipProvider>
          <ChannelsProvider>
            <ChannelCardFixture
              channel={makeChannel(JSON.stringify({ billing_ratio: 0.35 }))}
            />
          </ChannelsProvider>
        </TooltipProvider>
      </QueryClientProvider>
    )
    expect(screen.getByText('0.35x')).toBeVisible()
    queryClient.clear()
  })
})

describe('ChannelBillingRatioField', () => {
  test('keeps empty string and explicit 0 distinct during controlled edits', () => {
    render(<FieldFixture defaultValue='0.35' />)
    const input = screen.getByLabelText('Channel Billing Ratio')
    expect(input).toHaveValue(0.35)

    fireEvent.change(input, { target: { value: '0' } })
    expect(screen.getByTestId('ratio-value')).toHaveTextContent(/^0$/)

    fireEvent.change(input, { target: { value: '' } })
    expect(screen.getByTestId('ratio-value')).toHaveTextContent(/^$/)
  })

  test('disables editing and shows permission notice when sensitive editing is locked', () => {
    render(<FieldFixture defaultValue='0.5' disabled sensitiveLocked />)
    expect(screen.getByLabelText('Channel Billing Ratio')).toBeDisabled()
    expect(
      screen.getByText('No permission to perform this action')
    ).toBeVisible()
  })
})
