package service

import (
	"strings"

	"github.com/MoeForge/moego/ojson"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
)

// ObserveExplicitZeroUsage records only original wire counters, before merging,
// estimation or conversion. Claude may split its input/output across events;
// OpenAI additionally requires a reported total. Optional counters and nested
// billing snapshots can veto zero, but can never supply missing primary fields.
func ObserveExplicitZeroUsage(info *relaycommon.RelayInfo, raw ojson.Result, input, output string, total bool) {
	if !info.HasChannelMeta() || !info.ChannelOtherSettings.TrustZeroUsage || !raw.IsObject() {
		return
	}
	facts := &info.Generation.ZeroUsage
	facts.Required = 3
	if total {
		facts.Required = 7
	}
	for i, key := range []string{input, output, "total_tokens"} {
		if i == 2 && !total {
			break
		}
		value := raw.Get(key)
		if value.Type == ojson.Number {
			facts.Fields |= 1 << i
		} else if value.Exists() {
			facts.NonZero = true
		}
	}
	facts.NonZero = facts.NonZero || zeroUsageHasNonZeroNumber(raw)
}

// zeroUsageHasNonZeroNumber deliberately includes cache, reasoning, tool and
// provider-native billing snapshots, even when outer counters report zero.
func zeroUsageHasNonZeroNumber(raw ojson.Result) bool {
	if raw.Type == ojson.Number {
		return raw.Num != 0
	}
	nonZero := false
	if raw.IsObject() || raw.IsArray() {
		raw.ForEach(func(key, value ojson.Result) bool {
			// Primary counters are strictly verified as numbers in ObserveExplicitZeroUsage;
			// optional auxiliary counters serialized as JSON null by proxies do not veto zero.
			if (strings.HasSuffix(key.Str, "_tokens") || strings.HasSuffix(key.Str, "TokenCount") || strings.HasSuffix(key.Str, "_requests")) && value.Type != ojson.Number && value.Type != ojson.Null {
				nonZero = true
				return false
			}
			nonZero = zeroUsageHasNonZeroNumber(value)
			return !nonZero
		})
	}
	return nonZero
}

// ObserveZeroUsageFinish excludes truncation and unknown/error finish reasons
// without changing existing retry, health or protocol-conversion behavior.
func ObserveZeroUsageFinish(info *relaycommon.RelayInfo, reason string) {
	switch reason {
	case "":
	case "stop", "tool_calls", "function_call", "end_turn", "tool_use", "stop_sequence":
		info.Generation.ZeroUsage.SawFinish = true
	default:
		info.Generation.ZeroUsage.Incomplete = true
	}
}

// MarkTrustedZeroUsage records a protocol-specific explicit-zero decision
// (such as Gemini usageMetadata) so settlement applies the same fixed-price,
// refund and logging behavior as Chat, Responses and Messages.
func MarkTrustedZeroUsage(info *relaycommon.RelayInfo) {
	if !info.HasChannelMeta() || !info.ChannelOtherSettings.TrustZeroUsage {
		return
	}
	info.Generation.ZeroUsage.Trusted = true
}

// ShouldTrustZeroUsage is shared by handlers and final settlement so a local
// estimate or converted billing_usage cannot turn an explicit upstream zero
// into a token charge. It never waives tool or fixed-price charges.
func ShouldTrustZeroUsage(info *relaycommon.RelayInfo) bool {
	if !info.HasChannelMeta() || !info.ChannelOtherSettings.TrustZeroUsage {
		return false
	}
	facts := info.Generation.ZeroUsage
	if facts.NonZero || facts.Incomplete || info.Generation.DownstreamStopped {
		return false
	}
	if facts.Trusted {
		return true
	}
	if facts.Required == 0 || facts.Fields&facts.Required != facts.Required || (facts.RequireFinish && !facts.SawFinish) {
		return false
	}
	for _, finished := range facts.ChatChoices {
		if !finished {
			return false
		}
	}
	if info.StreamStatus != nil {
		end := info.StreamStatus.OutcomeSnapshot()
		return (end.EndReason == relaycommon.StreamEndReasonDone || end.EndReason == relaycommon.StreamEndReasonEOF) && end.Response == relaycommon.ResponseOutcomeCompleted && !end.HasErrors
	}
	return !info.IsStream && !info.Generation.JSONUnfinished
}
