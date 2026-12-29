package helper

import (
	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/constant"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	hosttypes "github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
)

// applyChannelBillingRatio overlays the channel's configured billing_ratio onto
// groupRatioInfo when the global switch is enabled. When disabled, it returns
// groupRatioInfo unchanged so existing billing and log behavior stay identical.
// It reads channel settings from gin.Context rather than relayInfo.ChannelMeta,
// which can still be nil during the initial pre-consume pass.
func applyChannelBillingRatio(ctx *gin.Context, groupRatioInfo hosttypes.GroupRatioInfo) hosttypes.GroupRatioInfo {
	if !operation_setting.IsChannelBillingRatioEnabled() {
		return groupRatioInfo
	}

	if groupRatioInfo.HasSpecialRatio {
		groupRatioInfo.RatioSource = hosttypes.RatioSourceUserGroup
		groupRatioInfo.OriginalGroupRatio = groupRatioInfo.GroupSpecialRatio
	} else {
		groupRatioInfo.RatioSource = hosttypes.RatioSourceGroup
		groupRatioInfo.OriginalGroupRatio = groupRatioInfo.GroupRatio
	}

	otherSettings, ok := channelOtherSettingsFromContext(ctx)
	if !ok || otherSettings.BillingRatio == nil {
		return groupRatioInfo
	}
	if err := otherSettings.ValidateBillingRatio(); err != nil {
		common.SysError(common.LogText("invalid channel billing_ratio, falling back to group ratio: %s", err.Error()))
		return groupRatioInfo
	}

	ratio := *otherSettings.BillingRatio
	groupRatioInfo.GroupRatio = ratio
	groupRatioInfo.HasSpecialRatio = false
	groupRatioInfo.GroupSpecialRatio = -1
	groupRatioInfo.RatioSource = hosttypes.RatioSourceChannel
	groupRatioInfo.ChannelBillingRatio = &ratio
	return groupRatioInfo
}

func channelOtherSettingsFromContext(ctx *gin.Context) (dto.ChannelOtherSettings, bool) {
	if ctx == nil {
		return dto.ChannelOtherSettings{}, false
	}
	raw, exists := common.GetContextKey(ctx, constant.ContextKeyChannelOtherSetting)
	if !exists || raw == nil {
		return dto.ChannelOtherSettings{}, false
	}
	switch v := raw.(type) {
	case dto.ChannelOtherSettings:
		return v, true
	case *dto.ChannelOtherSettings:
		if v == nil {
			return dto.ChannelOtherSettings{}, false
		}
		return *v, true
	default:
		return dto.ChannelOtherSettings{}, false
	}
}
