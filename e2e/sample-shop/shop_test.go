// The suite that .github/workflows/real-service.yml runs. It is small on purpose: it tries the
// service and the action, not this repository.
package shop

import "testing"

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
	if got := total(); got != 0 {
		t.Fatalf("an empty cart costs %d", got)
	}
}
