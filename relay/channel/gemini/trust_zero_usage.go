package gemini

import (
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
)

// shouldTrustGeminiZeroUsageResponse reports whether a normally finished
// non-streaming Gemini response with explicit all-zero usageMetadata should
// settle at zero tokens instead of falling back to local estimation.
func shouldTrustGeminiZeroUsageResponse(info *relaycommon.RelayInfo, response *dto.GeminiChatResponse) bool {
	if info == nil || !info.ChannelOtherSettings.TrustZeroUsage || response == nil {
		return false
	}
	// Require an explicit usageMetadata object (HasUsageMetadata) and a finished response.
	if response.GetUsageMetadata() == nil || info.Generation.JSONUnfinished {
		return false
	}
	return true
}

// shouldTrustGeminiZeroUsageStream reports whether a normally finished Gemini
// stream with explicit all-zero usageMetadata should settle at zero tokens
// instead of falling back to local estimation.
func shouldTrustGeminiZeroUsageStream(info *relaycommon.RelayInfo, sawUsageMetadata bool, streamErr error, downstreamStopped bool) bool {
	if info == nil || !info.ChannelOtherSettings.TrustZeroUsage || !sawUsageMetadata || streamErr != nil || downstreamStopped {
		return false
	}
	if info.StreamStatus == nil {
		return false
	}
	end := info.StreamStatus.OutcomeSnapshot()
	// Require explicit stream completion (DONE or EOF after a non-failed finishReason)
	// with no errors so client disconnects and truncated streams still bill locally.
	finished := end.EndReason == relaycommon.StreamEndReasonDone ||
		(end.EndReason == relaycommon.StreamEndReasonEOF && end.Response == relaycommon.ResponseOutcomeCompleted)
	return finished && !end.HasErrors && end.Response != relaycommon.ResponseOutcomeFailed
}
