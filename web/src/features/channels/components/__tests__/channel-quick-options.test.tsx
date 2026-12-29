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
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from '@tanstack/react-router'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { useForm } from 'react-hook-form'
import { beforeEach, describe, expect, test, vi } from 'vitest'

import { Form } from '@/components/ui/form'
import { api } from '@/lib/api'

import {
  CHANNEL_TYPE_NEW_API,
  CHANNEL_TYPE_SUB2API,
  CHANNEL_TYPE_TASK_PLUGIN,
} from '../../constants'
import { CHANNEL_TYPE_ADVANCED_CUSTOM } from '../../lib/advanced-custom'
import {
  CHANNEL_FORM_DEFAULT_VALUES,
  transformChannelToFormDefaults,
  transformFormDataToCreatePayload,
  transformFormDataToUpdatePayload,
  type ChannelFormValues,
} from '../../lib/channel-form'
import { channelSchema } from '../../types'
import { ChannelQuickOptions } from '../channel-quick-options'
import type { PassthroughKind } from '../dialogs/passthrough-warning-dialog'

type HarnessProps = {
  channelType?: number
  layout?: 'stacked' | 'inline'
  values?: Partial<ChannelFormValues>
  updatedAdvancedCustom?: string
  sensitiveLocked?: boolean
  disabled?: boolean
  confirm: (kind: PassthroughKind) => Promise<boolean>
  onSave?: (values: ChannelFormValues) => void
}

function QuickOptionsHarness(props: HarnessProps) {
  const channelType = props.channelType ?? 1
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
  )
  const [router] = useState(() =>
    createRouter({
      routeTree: createRootRoute(),
      history: createMemoryHistory({ initialEntries: ['/'] }),
    })
  )
  const form = useForm<ChannelFormValues>({
    defaultValues: {
      ...CHANNEL_FORM_DEFAULT_VALUES,
      type: channelType,
      ...props.values,
    },
  })
  return (
    <QueryClientProvider client={client}>
      <RouterContextProvider router={router}>
        <Form {...form}>
          <form
            onSubmit={form.handleSubmit((values) => props.onSave?.(values))}
          >
            <ChannelQuickOptions
              channelType={channelType}
              sensitiveLocked={props.sensitiveLocked ?? false}
              disabled={props.disabled ?? false}
              layout={props.layout}
              confirmEnablePassthrough={props.confirm}
            />
            {props.updatedAdvancedCustom !== undefined && (
              <button
                type='button'
                onClick={() =>
                  form.setValue('advanced_custom', props.updatedAdvancedCustom)
                }
              >
                Update routes
              </button>
            )}
            <button type='submit'>Save</button>
          </form>
        </Form>
      </RouterContextProvider>
    </QueryClientProvider>
  )
}

const HEADERS_SWITCH = { name: 'Pass Through Request Headers' }
const BODY_SWITCH = { name: 'Pass Through Body' }

beforeEach(() => {
  vi.spyOn(api, 'get').mockResolvedValue({
    data: { success: true, data: {} },
  })
})

describe('header passthrough quick option', () => {
  test('is checked when the header override contains the wildcard rule', () => {
    render(
      <QuickOptionsHarness
        values={{ header_override: '{"*": true, "X-Foo": "bar"}' }}
        confirm={() => Promise.resolve(true)}
      />
    )
    expect(screen.getByRole('switch', HEADERS_SWITCH)).toBeChecked()
  })

  test('is unchecked when the header override has no wildcard rule', () => {
    render(
      <QuickOptionsHarness
        values={{ header_override: '{"X-Foo": "bar"}' }}
        confirm={() => Promise.resolve(true)}
      />
    )
    expect(screen.getByRole('switch', HEADERS_SWITCH)).not.toBeChecked()
  })

  test('enabling asks for confirmation and merges the wildcard rule into existing overrides on approval', async () => {
    const user = userEvent.setup()
    const confirm = vi.fn(() => Promise.resolve(true))
    const saved: ChannelFormValues[] = []
    render(
      <QuickOptionsHarness
        values={{ header_override: '{"X-Foo": "bar"}' }}
        confirm={confirm}
        onSave={(values) => saved.push(values)}
      />
    )
    const toggle = screen.getByRole('switch', HEADERS_SWITCH)
    await user.click(toggle)
    expect(confirm).toHaveBeenCalledWith('headers')
    await waitFor(() => expect(toggle).toBeChecked())
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(JSON.parse(saved[0].header_override ?? '')).toEqual({
      '*': true,
      'X-Foo': 'bar',
    })
  })

  test('declining the confirmation leaves the header override untouched', async () => {
    const user = userEvent.setup()
    const saved: ChannelFormValues[] = []
    render(
      <QuickOptionsHarness
        values={{ header_override: '' }}
        confirm={() => Promise.resolve(false)}
        onSave={(values) => saved.push(values)}
      />
    )
    const toggle = screen.getByRole('switch', HEADERS_SWITCH)
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(toggle).not.toBeChecked()
    expect(saved[0].header_override).toBe('')
  })

  test('disabling removes the wildcard rule immediately without asking', async () => {
    const user = userEvent.setup()
    const confirm = vi.fn(() => Promise.resolve(true))
    const saved: ChannelFormValues[] = []
    render(
      <QuickOptionsHarness
        values={{ header_override: '{"*": true}' }}
        confirm={confirm}
        onSave={(values) => saved.push(values)}
      />
    )
    const toggle = screen.getByRole('switch', HEADERS_SWITCH)
    expect(toggle).toBeChecked()
    await user.click(toggle)
    expect(confirm).not.toHaveBeenCalled()
    expect(toggle).not.toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0].header_override).toBe('')
  })

  test('invalid header override JSON disables the switch and explains why', async () => {
    const user = userEvent.setup()
    const confirm = vi.fn(() => Promise.resolve(true))
    render(
      <QuickOptionsHarness
        values={{ header_override: '{"*": tru' }}
        confirm={confirm}
      />
    )
    const toggle = screen.getByRole('switch', HEADERS_SWITCH)
    expect(toggle).toHaveAttribute('aria-disabled', 'true')
    expect(toggle).not.toBeChecked()
    expect(
      screen.getByText('Fix the Request Header Override JSON first')
    ).toBeVisible()
    await user.click(toggle)
    expect(confirm).not.toHaveBeenCalled()
  })

  test('inline layout surfaces the warning as the toggle tooltip', () => {
    render(
      <QuickOptionsHarness
        layout='inline'
        confirm={() => Promise.resolve(true)}
      />
    )
    const toggle = screen.getByRole('switch', HEADERS_SWITCH)
    expect(toggle.closest('[title]')).toHaveAttribute(
      'title',
      'Enable when the upstream needs client information from Codex or Claude Code headers; may expose client information'
    )
  })
})

describe('body passthrough quick option', () => {
  test.each([
    { channelType: 1, enabled: true },
    { channelType: CHANNEL_TYPE_ADVANCED_CUSTOM, enabled: true },
    { channelType: CHANNEL_TYPE_ADVANCED_CUSTOM, enabled: false },
    { channelType: CHANNEL_TYPE_ADVANCED_CUSTOM, enabled: undefined },
  ])(
    'channel type $channelType preserves body passthrough $enabled through create, update and reload',
    ({ channelType, enabled }) => {
      const channel = channelSchema.parse({
        id: 42,
        name: 'Body passthrough channel',
        type: channelType,
        key: '',
        status: 1,
        created_time: 0,
        test_time: 0,
        response_time: 0,
        balance_updated_time: 0,
        setting: JSON.stringify({ pass_through_body_enabled: enabled }),
      })
      const values = transformChannelToFormDefaults(channel)
      const payloads = [
        transformFormDataToCreatePayload(values).channel,
        transformFormDataToUpdatePayload(values, channel.id),
      ]
      for (const payload of payloads) {
        expect(
          JSON.parse(payload.setting ?? '{}').pass_through_body_enabled
        ).toBe(enabled === true)
        expect(
          transformChannelToFormDefaults({ ...channel, ...payload })
            .pass_through_body_enabled
        ).toBe(enabled === true)
      }
    }
  )

  test('enabling asks for confirmation and disabling does not', async () => {
    const user = userEvent.setup()
    const confirm = vi.fn(() => Promise.resolve(true))
    render(<QuickOptionsHarness confirm={confirm} />)
    const toggle = screen.getByRole('switch', BODY_SWITCH)
    expect(toggle).not.toBeChecked()
    await user.click(toggle)
    expect(confirm).toHaveBeenCalledWith('body')
    await waitFor(() => expect(toggle).toBeChecked())
    await user.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  test('declining the confirmation keeps body passthrough off', async () => {
    const user = userEvent.setup()
    const saved: ChannelFormValues[] = []
    render(
      <QuickOptionsHarness
        confirm={() => Promise.resolve(false)}
        onSave={(values) => saved.push(values)}
      />
    )
    const toggle = screen.getByRole('switch', BODY_SWITCH)
    await user.click(toggle)
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(toggle).not.toBeChecked()
    expect(saved[0].pass_through_body_enabled).toBe(false)
  })

  test('shows the consequence warning as the switch description', () => {
    render(<QuickOptionsHarness confirm={() => Promise.resolve(true)} />)
    expect(
      screen.getByText(
        'Preserve upstream-specific fields when API formats match; bypasses model redirect, parameter override and format conversion'
      )
    ).toBeVisible()
  })
})

describe("don't charge failures without output quick option", () => {
  const NO_CHARGE_SWITCH = { name: "Don't charge failures without output" }

  test('enabling warns first, waives the charge only after the user confirms and shows the switch in the warning color', async () => {
    const user = userEvent.setup()
    const saved: ChannelFormValues[] = []
    render(
      <QuickOptionsHarness
        confirm={() => Promise.resolve(true)}
        onSave={(values) => saved.push(values)}
      />
    )
    const toggle = screen.getByRole('switch', NO_CHARGE_SWITCH)
    await user.click(toggle)
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveTextContent("Don't charge failures without output?")
    expect(dialog).toHaveTextContent(
      'The upstream may still bill; you cover the loss yourself'
    )
    expect(toggle).not.toBeChecked()
    await user.click(
      screen.getByRole('button', { name: 'OK, I understand the risk of loss' })
    )
    await waitFor(() => expect(toggle).toBeChecked())
    expect(toggle).toHaveClass('data-checked:bg-warning')
    expect(screen.getByRole('switch', BODY_SWITCH)).not.toHaveClass(
      'data-checked:bg-warning'
    )
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    expect(saved[0].no_charge_empty_failure).toBe(true)
  })

  test('cancelling the warning keeps charging these failures', async () => {
    const user = userEvent.setup()
    render(<QuickOptionsHarness confirm={() => Promise.resolve(true)} />)
    const toggle = screen.getByRole('switch', NO_CHARGE_SWITCH)
    await user.click(toggle)
    await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() =>
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    )
    expect(toggle).not.toBeChecked()
  })

  test('turning the waiver off takes effect without a warning', async () => {
    const user = userEvent.setup()
    render(
      <QuickOptionsHarness
        confirm={() => Promise.resolve(true)}
        values={{ no_charge_empty_failure: true }}
      />
    )
    const toggle = screen.getByRole('switch', NO_CHARGE_SWITCH)
    expect(toggle).toBeChecked()
    await user.click(toggle)
    expect(toggle).not.toBeChecked()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  test.each([true, false])(
    'waiver %s survives create, update and reload, and is omitted from settings when off',
    (enabled) => {
      const channel = channelSchema.parse({
        id: 43,
        name: 'Empty failure channel',
        type: 14,
        key: '',
        status: 1,
        created_time: 0,
        test_time: 0,
        response_time: 0,
        balance_updated_time: 0,
        setting: JSON.stringify(
          enabled ? { no_charge_empty_failure: true } : {}
        ),
      })
      const values = transformChannelToFormDefaults(channel)
      expect(values.no_charge_empty_failure).toBe(enabled)
      const payloads = [
        transformFormDataToCreatePayload(values).channel,
        transformFormDataToUpdatePayload(values, channel.id),
      ]
      for (const payload of payloads) {
        const setting = JSON.parse(payload.setting ?? '{}')
        expect(setting.no_charge_empty_failure).toBe(enabled ? true : undefined)
        expect(
          transformChannelToFormDefaults({ ...channel, ...payload })
            .no_charge_empty_failure
        ).toBe(enabled)
      }
    }
  )
})

test('task plugin channels hide both passthrough switches', () => {
  render(
    <QuickOptionsHarness
      channelType={CHANNEL_TYPE_TASK_PLUGIN}
      confirm={() => Promise.resolve(true)}
    />
  )
  expect(screen.queryByRole('switch', BODY_SWITCH)).not.toBeInTheDocument()
  expect(screen.queryByRole('switch', HEADERS_SWITCH)).not.toBeInTheDocument()
  expect(
    screen.queryByRole('switch', {
      name: "Don't charge failures without output",
    })
  ).not.toBeInTheDocument()
  expect(
    screen.getByRole('switch', { name: 'Auto-disable channel' })
  ).toBeInTheDocument()
})

describe('responses websocket quick option', () => {
  const WEBSOCKET_SWITCH = { name: 'Responses WebSocket' }

  test.each([
    1,
    57,
    CHANNEL_TYPE_ADVANCED_CUSTOM,
    CHANNEL_TYPE_SUB2API,
    CHANNEL_TYPE_NEW_API,
  ])('is offered for channel type %s', (channelType) => {
    render(
      <QuickOptionsHarness
        channelType={channelType}
        confirm={() => Promise.resolve(true)}
      />
    )
    expect(screen.getByRole('switch', WEBSOCKET_SWITCH)).toBeInTheDocument()
  })

  test.each([14, CHANNEL_TYPE_TASK_PLUGIN])(
    'is hidden for channel type %s',
    (channelType) => {
      render(
        <QuickOptionsHarness
          channelType={channelType}
          confirm={() => Promise.resolve(true)}
        />
      )
      expect(
        screen.queryByRole('switch', WEBSOCKET_SWITCH)
      ).not.toBeInTheDocument()
    }
  )
})

describe('trust zero usage quick option', () => {
  const TRUST_ZERO_SWITCH = { name: /Trust zero usage/ }
  const geminiRoute = {
    incoming_path: '/v1beta/models/{model}:generateContent',
    upstream_path: '/v1beta/models/{model}:generateContent',
    converter: 'none',
  }

  test('keeps the channel setting when routes change or are removed', async () => {
    const user = userEvent.setup()
    const saved: ChannelFormValues[] = []
    render(
      <QuickOptionsHarness
        channelType={CHANNEL_TYPE_ADVANCED_CUSTOM}
        values={{
          advanced_custom: JSON.stringify({ advanced_routes: [geminiRoute] }),
          trust_zero_usage: true,
          settings: JSON.stringify({ trust_zero_usage: true }),
        }}
        updatedAdvancedCustom={JSON.stringify({ advanced_routes: [] })}
        confirm={() => Promise.resolve(true)}
        onSave={(values) => saved.push(values)}
      />
    )
    expect(screen.getByRole('switch', TRUST_ZERO_SWITCH)).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Update routes' }))
    expect(screen.getByRole('switch', TRUST_ZERO_SWITCH)).toBeChecked()
    await user.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(saved).toHaveLength(1))
    const payload = transformFormDataToUpdatePayload(saved[0], 113)
    expect(JSON.parse(payload.settings ?? '{}').trust_zero_usage).toBe(true)
  })

  test.each(['stacked', 'inline'] as const)(
    'shows and saves the switch for a Gemini native custom route in %s layout',
    async (layout) => {
      const user = userEvent.setup()
      const saved: ChannelFormValues[] = []
      const advancedCustom = { advanced_routes: [geminiRoute] }
      render(
        <QuickOptionsHarness
          channelType={CHANNEL_TYPE_ADVANCED_CUSTOM}
          layout={layout}
          values={{ advanced_custom: JSON.stringify(advancedCustom) }}
          confirm={() => Promise.resolve(true)}
          onSave={(values) => saved.push(values)}
        />
      )
      const toggle = screen.getByRole('switch', TRUST_ZERO_SWITCH)
      expect(toggle).not.toBeChecked()
      await user.click(toggle)
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saved).toHaveLength(1))
      for (const payload of [
        transformFormDataToCreatePayload(saved[0]).channel,
        transformFormDataToUpdatePayload(saved[0], 113),
      ]) {
        const settings = JSON.parse(payload.settings ?? '{}')
        expect(settings.trust_zero_usage).toBe(true)
        expect(settings.advanced_custom.advanced_routes).toEqual(
          expect.arrayContaining([expect.objectContaining(geminiRoute)])
        )
      }
    }
  )

  test.each([
    {
      incoming_path: '/v1/chat/completions',
      upstream_path: '/v1beta/models/{model}:generateContent',
      converter: 'openai_chat_completions_to_gemini_generate_content',
    },
    {
      incoming_path: '/v1/responses',
      upstream_path: '/v1beta/models/{model}:generateContent',
      converter: 'openai_responses_to_gemini_generate_content',
    },
  ])(
    'shows the switch for a converter targeting Gemini: $converter',
    (route) => {
      render(
        <QuickOptionsHarness
          channelType={CHANNEL_TYPE_ADVANCED_CUSTOM}
          values={{
            advanced_custom: JSON.stringify({ advanced_routes: [route] }),
          }}
          confirm={() => Promise.resolve(true)}
        />
      )
      expect(screen.getByRole('switch', TRUST_ZERO_SWITCH)).toBeInTheDocument()
    }
  )

  test.each([
    { advanced_routes: [] },
    {
      advanced_routes: [
        {
          incoming_path: '/v1/chat/completions',
          upstream_path: '/v1/chat/completions',
          converter: 'none',
        },
      ],
    },
    {
      advanced_routes: [
        {
          incoming_path: '/v1/responses',
          upstream_path: '/v1/responses',
          converter: 'none',
        },
      ],
    },
    {
      advanced_routes: [
        {
          incoming_path: '/v1/messages',
          upstream_path: '/v1/messages',
          converter: 'none',
        },
      ],
    },
    {
      advanced_routes: [
        {
          ...geminiRoute,
          upstream_path: '/v1/responses',
          converter: 'gemini_generate_content_to_openai_responses',
        },
      ],
    },
    {
      advanced_routes: [
        {
          incoming_path: '/v1/chat/completions',
          upstream_path: '/v1/responses',
          converter: 'openai_chat_completions_to_openai_responses',
          models: ['gemini-4-neon'],
          auth: { type: 'header', name: 'X-Provider-Auth', value: '{api_key}' },
        },
      ],
    },
  ])(
    'shows and saves the channel setting without a Gemini response route: %j',
    (config) => {
      const advancedCustom = JSON.stringify(config)
      render(
        <QuickOptionsHarness
          channelType={CHANNEL_TYPE_ADVANCED_CUSTOM}
          values={{ advanced_custom: advancedCustom, trust_zero_usage: true }}
          confirm={() => Promise.resolve(true)}
        />
      )
      expect(screen.getByRole('switch', TRUST_ZERO_SWITCH)).toBeChecked()
      const formValues: ChannelFormValues = {
        ...CHANNEL_FORM_DEFAULT_VALUES,
        type: CHANNEL_TYPE_ADVANCED_CUSTOM,
        advanced_custom: advancedCustom,
        trust_zero_usage: true,
        settings: JSON.stringify({
          trust_zero_usage: true,
          provider_metadata: 'preserve',
        }),
      }
      for (const payload of [
        transformFormDataToCreatePayload(formValues).channel,
        transformFormDataToUpdatePayload(formValues, 113),
      ]) {
        const settings = JSON.parse(payload.settings ?? '{}')
        expect(settings.trust_zero_usage).toBe(true)
        expect(settings.provider_metadata).toBe('preserve')
        expect(settings.advanced_custom.advanced_routes).toHaveLength(
          config.advanced_routes.length
        )
        for (const [index, route] of config.advanced_routes.entries()) {
          expect(settings.advanced_custom.advanced_routes[index]).toEqual(
            expect.objectContaining(route)
          )
          // Disabled passthrough is omitted by the existing route normalizer.
          expect(
            settings.advanced_custom.advanced_routes[index]
              .pass_through_body_enabled
          ).not.toBe(true)
        }
      }
    }
  )

  test.each([{ sensitiveLocked: true }, { disabled: true }])(
    'prevents changing the custom channel setting when controls are locked: %j',
    async (locked) => {
      const user = userEvent.setup()
      render(
        <QuickOptionsHarness
          channelType={CHANNEL_TYPE_ADVANCED_CUSTOM}
          {...locked}
          confirm={() => Promise.resolve(true)}
        />
      )
      const toggle = screen.getByRole('switch', TRUST_ZERO_SWITCH)
      expect(toggle).toHaveAttribute('aria-disabled', 'true')
      await user.click(toggle)
      expect(toggle).not.toBeChecked()
    }
  )

  test.each([24, 41, CHANNEL_TYPE_SUB2API, CHANNEL_TYPE_NEW_API])(
    'shows the switch on Gemini-capable channel type %i and toggles it',
    async (channelType) => {
      const user = userEvent.setup()
      const saved: ChannelFormValues[] = []
      render(
        <QuickOptionsHarness
          channelType={channelType}
          confirm={() => Promise.resolve(true)}
          onSave={(v) => saved.push(v)}
        />
      )
      const toggle = screen.getByRole('switch', TRUST_ZERO_SWITCH)
      expect(toggle).not.toBeChecked()
      await user.click(toggle)
      expect(toggle).toBeChecked()
      expect(toggle).toHaveClass('data-checked:bg-warning')
      await user.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saved).toHaveLength(1))
      expect(saved[0].trust_zero_usage).toBe(true)
    }
  )

  test('hides the switch on channel types outside the supported type list', () => {
    render(
      <QuickOptionsHarness
        channelType={14}
        confirm={() => Promise.resolve(true)}
      />
    )
    expect(
      screen.queryByRole('switch', TRUST_ZERO_SWITCH)
    ).not.toBeInTheDocument()
  })

  test.each(
    [
      24,
      41,
      CHANNEL_TYPE_ADVANCED_CUSTOM,
      CHANNEL_TYPE_SUB2API,
      CHANNEL_TYPE_NEW_API,
    ].flatMap((channelType) =>
      [true, false].map((enabled) => ({ channelType, enabled }))
    )
  )(
    'trust_zero_usage $enabled survives create, update and reload for type $channelType',
    ({ channelType, enabled }) => {
      const channel = channelSchema.parse({
        id: 79,
        name: 'Gemini channel',
        type: channelType,
        key: '',
        status: 1,
        created_time: 0,
        test_time: 0,
        response_time: 0,
        balance_updated_time: 0,
        settings: JSON.stringify({
          ...(enabled ? { trust_zero_usage: true } : {}),
          ...(channelType === CHANNEL_TYPE_ADVANCED_CUSTOM
            ? { advanced_custom: { advanced_routes: [geminiRoute] } }
            : {}),
        }),
      })
      const values = transformChannelToFormDefaults(channel)
      expect(values.trust_zero_usage).toBe(enabled)
      const payloads = [
        transformFormDataToCreatePayload(values).channel,
        transformFormDataToUpdatePayload(values, channel.id),
      ]
      for (const payload of payloads) {
        const settings = JSON.parse(payload.settings ?? '{}')
        expect(settings.trust_zero_usage).toBe(enabled ? true : undefined)
        expect(
          transformChannelToFormDefaults({ ...channel, ...payload })
            .trust_zero_usage
        ).toBe(enabled)
      }
    }
  )
})
