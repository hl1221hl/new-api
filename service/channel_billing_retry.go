package service

import (
	"errors"
	"fmt"
	"math"
	"net/http"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/model"
	"github.com/QuantumNous/new-api/pkg/billingexpr"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/dto"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/setting/operation_setting"
	hosttypes "github.com/QuantumNous/new-api/types"
	"github.com/gin-gonic/gin"
)

// prepareBillingForSelectedChannel refreshes pre-consume estimates and billing
// reservations across tiered_expr, fixed-price (UsePrice), and legacy ratio
// modes when channel-level billing ratios are enabled.
func prepareBillingForSelectedChannel(c *gin.Context, relayInfo *relaycommon.RelayInfo) *types.NewAPIError {
	if relayInfo == nil {
		return nil
	}
	groupRatio := relayInfo.PriceData.GroupRatioInfo.GroupRatio
	if math.IsNaN(groupRatio) || math.IsInf(groupRatio, 0) || groupRatio < 0 {
		return types.NewErrorWithStatusCode(
			fmt.Errorf("invalid group ratio: %v", groupRatio),
			types.ErrorCodeModelPriceError,
			http.StatusBadRequest,
			types.ErrOptionWithSkipRetry(),
		)
	}

	var (
		snap                *billingexpr.BillingSnapshot
		prevEstimate        int
		newEstimate         int
		ratioChanged        bool
		modelInherentlyFree bool
		err                 error
	)

	if s := relayInfo.TieredBillingSnapshot; s != nil && s.BillingMode == "tiered_expr" {
		snap = s
		prevEstimate = snap.EstimatedQuotaAfterGroup
		if snap.GroupRatio == groupRatio {
			newEstimate = snap.EstimatedQuotaAfterGroup
		} else {
			newEstimate, err = billingexpr.QuotaRoundStrict(snap.EstimatedQuotaBeforeGroup * groupRatio)
			if err != nil {
				return types.NewErrorWithStatusCode(err, types.ErrorCodeModelPriceError, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
			}
			ratioChanged = true
		}
	} else if relayInfo.PriceData.UsePrice {
		prevEstimate = relayInfo.PriceData.QuotaToPreConsume
		quotaFloat := relayInfo.PriceData.ApplyOtherRatiosToFloat(relayInfo.PriceData.ModelPrice * common.QuotaPerUnit * groupRatio)
		newEstimate, err = common.QuotaFromFloatStrict(quotaFloat)
		if err != nil {
			return types.NewErrorWithStatusCode(err, types.ErrorCodeModelPriceError, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
		}
		modelInherentlyFree = relayInfo.PriceData.ModelPrice == 0
		ratioChanged = newEstimate != prevEstimate || (relayInfo.PriceData.FreeModel && groupRatio > 0 && !modelInherentlyFree)
	} else {
		prevEstimate = relayInfo.PriceData.QuotaToPreConsume
		if _, isImage := relayInfo.Request.(*dto.ImageRequest); isImage && relayInfo.ImageQuotaBeforeGroup > 0 {
			newEstimate, err = common.QuotaFromFloatStrict(relayInfo.PriceData.ApplyOtherRatiosToFloat(relayInfo.ImageQuotaBeforeGroup * groupRatio))
		} else {
			preConsumeMultiplier, mulErr := operation_setting.InputPreConsumeMultiplier()
			if mulErr != nil {
				return types.NewErrorWithStatusCode(mulErr, types.ErrorCodeModelPriceError, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
			}
			preConsumedTokens := float64(relayInfo.GetEstimatePromptTokens()) * preConsumeMultiplier
			newEstimate, err = common.QuotaFromFloatStrict(preConsumedTokens * relayInfo.PriceData.ModelRatio * groupRatio)
		}
		if err != nil {
			return types.NewErrorWithStatusCode(err, types.ErrorCodeModelPriceError, http.StatusBadRequest, types.ErrOptionWithSkipRetry())
		}
		modelInherentlyFree = relayInfo.PriceData.ModelRatio == 0
		ratioChanged = newEstimate != prevEstimate || (relayInfo.PriceData.FreeModel && groupRatio > 0 && !modelInherentlyFree)
	}

	if groupRatio == 0 || (modelInherentlyFree && !operation_setting.GetQuotaSetting().EnableFreeModelPreConsume) {
		// Paid-to-free keeps FreeModel as-is so an existing BillingSession
		// still settles to 0 and refunds its reservation.
		relayInfo.PriceData.QuotaToPreConsume = newEstimate
		if snap != nil {
			snap.GroupRatio = groupRatio
			snap.EstimatedQuotaAfterGroup = newEstimate
		}
		return nil
	}

	if relayInfo.Billing == nil {
		// Free-to-paid (0 -> paid): clear FreeModel and establish a BillingSession
		// so wallet, token, and subscription checks run before upstream dispatch.
		relayInfo.PriceData.FreeModel = false
		relayInfo.PriceData.QuotaToPreConsume = newEstimate
		if snap != nil {
			snap.GroupRatio = groupRatio
			snap.EstimatedQuotaAfterGroup = newEstimate
		}
		return PreConsumeBilling(c, newEstimate, relayInfo)
	}

	relayInfo.PriceData.FreeModel = false
	if ratioChanged && newEstimate > prevEstimate {
		if err := relayInfo.Billing.ReserveBeforeSubmit(newEstimate); err != nil {
			var apiErr *types.NewAPIError
			if errors.As(err, &apiErr) {
				return apiErr
			}
			return types.NewErrorWithStatusCode(err, types.ErrorCodeInsufficientUserQuota, http.StatusForbidden, types.ErrOptionWithSkipRetry())
		}
		relayInfo.FinalPreConsumedQuota = relayInfo.Billing.GetPreConsumedQuota()
	}
	relayInfo.PriceData.QuotaToPreConsume = newEstimate
	if snap != nil {
		snap.GroupRatio = groupRatio
		snap.EstimatedQuotaAfterGroup = newEstimate
	}
	return nil
}

// appendGroupRatioAdminInfo writes billing ratio provenance into admin_info so
// administrators can audit channel ratio overrides without exposing internal
// channel multipliers to regular users.
func appendGroupRatioAdminInfo(info hosttypes.GroupRatioInfo, other *model.LogOther) {
	if other == nil || info.RatioSource == "" {
		return
	}
	other.SetAdmin("ratio_source", info.RatioSource)
	other.SetAdmin("original_group_ratio", info.OriginalGroupRatio)
	if info.RatioSource == hosttypes.RatioSourceChannel && info.ChannelBillingRatio != nil {
		other.SetAdmin("channel_billing_ratio", *info.ChannelBillingRatio)
	}
}

// appendTaskBillingRatioAdminInfo writes ratio provenance captured in a task's
// BillingContext into admin_info for asynchronous refund/settlement logs.
func appendTaskBillingRatioAdminInfo(bc *model.TaskBillingContext, other *model.LogOther) {
	if other == nil || bc == nil || bc.RatioSource == "" {
		return
	}
	other.SetAdmin("ratio_source", bc.RatioSource)
	if bc.OriginalGroupRatio != nil {
		other.SetAdmin("original_group_ratio", *bc.OriginalGroupRatio)
	}
	if bc.RatioSource == hosttypes.RatioSourceChannel && bc.EffectiveGroupRatio != nil {
		other.SetAdmin("channel_billing_ratio", *bc.EffectiveGroupRatio)
	}
}
