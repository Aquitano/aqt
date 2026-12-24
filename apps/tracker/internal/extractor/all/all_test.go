package all

import (
	"regexp"
	"testing"

	"github.com/aquitano/aqt/apps/tracker/internal/extractor"
)

func TestEveryRuleIsCompleteAndItsPatternsCompile(t *testing.T) {
	seen := map[string]bool{}
	for _, rule := range extractor.Rules() {
		if rule.Extractor == "" || seen[rule.Extractor] || rule.Version < 1 || len(rule.Hosts) == 0 ||
			rule.DwellMS == 0 || rule.MaxBytes == 0 || rule.Recapture == "" || rule.QueryKeys == nil {
			t.Errorf("incomplete or repeated rule: %+v", rule)
		}
		seen[rule.Extractor] = true
		for _, pattern := range []string{rule.PathRegex, rule.ExcludePathRegex} {
			if _, err := regexp.Compile(pattern); err != nil {
				t.Errorf("%s: %v", rule.Extractor, err)
			}
		}
	}
}
