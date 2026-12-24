// The suite that .github/workflows/real-service.yml runs. It is small on purpose: it tries the
// service and the action, not this repository.
package shop

import (
	"os"
	"testing"
)

func total(prices ...int) int {
	sum := 0
	for _, price := range prices {
		sum += price
	}
	return sum
}

func TestAdd(t *testing.T) {
	if got := total(2, 3); got != 5 {
		t.Fatalf("total is %d", got)
	}
}

func TestPay(t *testing.T) {
	// TRIAL ONLY, never merge: fails until someone uses "Re-run jobs".
	if os.Getenv("GITHUB_RUN_ATTEMPT") == "1" {
		t.Fatal("this failure is on purpose")
	}
	if got := total(); got != 0 {
		t.Fatalf("an empty cart costs %d", got)
	}
}
