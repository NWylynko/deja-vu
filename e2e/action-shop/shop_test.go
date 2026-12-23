// The sample project of .github/workflows/action.yml.
package shop

import (
	"os"
	"testing"
)

// Leaves a mark, so that the job sees what ran without trusting any output.
func mark(t *testing.T) {
	file, err := os.OpenFile(os.Getenv("MARKS"), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	file.WriteString(t.Name() + "\n")
}

func TestAdd(t *testing.T) { mark(t) }

func TestPay(t *testing.T) {
	mark(t)
	if os.Getenv("SHOP_BROKEN") != "" {
		t.Fatal("wrong total")
	}
}
