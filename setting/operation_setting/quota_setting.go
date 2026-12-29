package operation_setting

import (
	"fmt"
	"math"
	"strconv"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/config"
)

const ChannelBillingRatioEnabledOptionKey = "quota_setting.channel_billing_ratio_enabled"

type QuotaSetting struct {
	EnableFreeModelPreConsume  bool    `json:"enable_free_model_pre_consume"` // 是否对免费模型启用预消耗
	TrustQuotaUSD              float64 `json:"trust_quota_usd"`               // 钱包免预扣门槛，0 表示禁用
	PreConsumeMultiplier       float64 `json:"pre_consume_multiplier"`        // 预计输入费用的预扣倍率，仅影响预留
	ChannelBillingRatioEnabled bool    `json:"channel_billing_ratio_enabled"` // 是否启用按渠道倍率覆盖分组倍率（默认关闭）
}

// 默认配置
var quotaSetting = QuotaSetting{
	EnableFreeModelPreConsume:  true,
	TrustQuotaUSD:              10,
	PreConsumeMultiplier:       1,
	ChannelBillingRatioEnabled: false,
}

func init() {
	// 注册到全局配置管理器
	config.GlobalConfig.Register("quota_setting", &quotaSetting)
}

func GetQuotaSetting() *QuotaSetting {
	return &quotaSetting
}

// IsChannelBillingRatioEnabled reports whether per-channel billing ratios
// override group ratios. Reads under OptionMapRWMutex to avoid data races
// with runtime option updates and multi-node sync.
func IsChannelBillingRatioEnabled() bool {
	common.OptionMapRWMutex.RLock()
	enabled := quotaSetting.ChannelBillingRatioEnabled
	common.OptionMapRWMutex.RUnlock()
	return enabled
}

// ValidateQuotaOption validates reservation settings before they are persisted.
func ValidateQuotaOption(key, value string) error {
	if key == ChannelBillingRatioEnabledOptionKey {
		if _, err := strconv.ParseBool(value); err != nil {
			return fmt.Errorf("%s must be a boolean", key)
		}
		return nil
	}
	if key != "quota_setting.trust_quota_usd" && key != "quota_setting.pre_consume_multiplier" {
		return nil
	}
	number, err := strconv.ParseFloat(value, 64)
	if err != nil || math.IsNaN(number) || math.IsInf(number, 0) || number < 0 {
		return fmt.Errorf("%s must be a finite non-negative number", key)
	}
	if key == "quota_setting.pre_consume_multiplier" && number == 0 {
		return fmt.Errorf("%s must be greater than zero", key)
	}
	return nil
}

// InputPreConsumeMultiplier rejects invalid runtime settings as well as invalid saves.
func InputPreConsumeMultiplier() (float64, error) {
	multiplier := quotaSetting.PreConsumeMultiplier
	if multiplier <= 0 || math.IsNaN(multiplier) || math.IsInf(multiplier, 0) {
		return 0, fmt.Errorf("pre-consume multiplier must be a finite number greater than zero")
	}
	return multiplier, nil
}
